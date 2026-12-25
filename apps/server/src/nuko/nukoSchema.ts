import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ensureOwnerMessagesIndex, OWNER_MESSAGES_INDEX } from "./constitution/ownerTexts.ts";
import { continuesRunOf } from "./memory/offTheRecord/decided.ts";
import {
  ensureUndecidedMessages,
  UNDECIDED_MESSAGES_TABLE,
} from "./memory/offTheRecord/undecided.ts";
import { ensureUnwatchedWorkers } from "./unwatchedWorkers.ts";
import { ensureLaterNotices } from "./wakeNews.ts";
import { MANUAL_CONTINUATION_SOURCE } from "../orchestration-v2/manualContinuationLookup.ts";

type MigrationRow = { readonly id: number; readonly name: string };

/**
 * Two Nuko schema changes once shipped as numbered migrations 127 and 128, and upstream then used
 * both ids. They now run from `ensureNukoSchema`, outside upstream's numbering, and a database
 * that recorded them releases those ids so upstream's own 127 onward run.
 */
const LEGACY_NUKO_MIGRATIONS: ReadonlyArray<MigrationRow> = [
  { id: 127, name: "ManualContinuationLookup" },
  { id: 128, name: "DropUnusedNukoAuditTables" },
];
const FIRST_LEGACY_ID = LEGACY_NUKO_MIGRATIONS[0]!.id;

/** Whether every row from id 127 on is one of Nuko's legacy migrations, in their original order. */
function hasOnlyLegacyNukoRows(later: ReadonlyArray<MigrationRow>): boolean {
  return (
    later.length > 0 &&
    later.every(
      (row, index) =>
        row.id === LEGACY_NUKO_MIGRATIONS[index]?.id &&
        row.name === LEGACY_NUKO_MIGRATIONS[index]?.name,
    )
  );
}

/** The history as startup leaves it after releasing Nuko's legacy migration ids. */
export function withoutLegacyNukoMigrations(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  const later = history.filter((row) => row.id >= FIRST_LEGACY_ID).toSorted((a, b) => a.id - b.id);
  return hasOnlyLegacyNukoRows(later) ? history.filter((row) => row.id < FIRST_LEGACY_ID) : history;
}

/** Deletes Nuko's legacy ledger rows so the migrator runs upstream's migrations with those ids. */
export const releaseLegacyNukoMigrationIds = Effect.fn("releaseLegacyNukoMigrationIds")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const tables = yield* sql`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
        `;
        if (tables.length === 0) return;
        const later = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations
          WHERE migration_id >= ${FIRST_LEGACY_ID}
          ORDER BY migration_id
        `;
        if (!hasOnlyLegacyNukoRows(later.map((row) => ({ id: row.migration_id, name: row.name }))))
          return;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= ${FIRST_LEGACY_ID}`;
        yield* Effect.log("Released Nuko's legacy migration ids for upstream migrations").pipe(
          Effect.annotateLogs({ released: later.map((row) => `${row.migration_id}_${row.name}`) }),
        );
      }),
    );
  },
);

const MANUAL_CONTINUATION_INDEX = "orchestration_v2_projection_runs_manual_continuation_idx";
// Bot history search lists a Bot's workers by parent or group; without these it reads every thread.
const THREAD_PARENT_INDEX = "nuko_projection_threads_parent_idx";
const THREAD_GROUP_INDEX = "nuko_projection_threads_group_idx";
const THREAD_BOTS_INDEX = "nuko_projection_threads_bots_idx";
const RUN_CONTINUES_INDEX = "nuko_projection_runs_continues_idx";
const USER_DELIVERY_OUTBOX_TABLE = "nuko_user_delivery_outbox";
const USER_DELIVERY_OUTBOX_INDEX = "nuko_user_delivery_outbox_pending_idx";
const LATER_NOTICES_TABLE = "nuko_later_notices";
const UNWATCHED_WORKERS_TABLE = "nuko_unwatched_workers";
// Tables of removed Nuko features: two write-only audit tables, standing intents, proactive
// proposals, and the condition waits that check-backs with `until` replaced.
const REMOVED_TABLES = [
  "nuko_push_decision_audit",
  "nuko_linked_cancel_audit",
  "nuko_standing_intents",
  "nuko_bot_proposals",
  "nuko_bot_waits",
] as const;

/** Whether Nuko's schema objects are already in place, read without the write lock. */
export const nukoSchemaIsCurrent = Effect.fn("nukoSchemaIsCurrent")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN (
      ${MANUAL_CONTINUATION_INDEX}, ${THREAD_PARENT_INDEX}, ${THREAD_GROUP_INDEX},
      ${THREAD_BOTS_INDEX}, ${RUN_CONTINUES_INDEX},
      ${USER_DELIVERY_OUTBOX_TABLE}, ${USER_DELIVERY_OUTBOX_INDEX},
      ${LATER_NOTICES_TABLE}, ${UNWATCHED_WORKERS_TABLE}, ${OWNER_MESSAGES_INDEX},
      ${UNDECIDED_MESSAGES_TABLE}
    ) OR name IN ${sql.in(REMOVED_TABLES)}
  `;
  const names = new Set(present.map((row) => row.name));
  return (
    names.has(MANUAL_CONTINUATION_INDEX) &&
    names.has(THREAD_PARENT_INDEX) &&
    names.has(THREAD_GROUP_INDEX) &&
    names.has(THREAD_BOTS_INDEX) &&
    names.has(RUN_CONTINUES_INDEX) &&
    names.has(USER_DELIVERY_OUTBOX_TABLE) &&
    names.has(USER_DELIVERY_OUTBOX_INDEX) &&
    names.has(LATER_NOTICES_TABLE) &&
    names.has(UNWATCHED_WORKERS_TABLE) &&
    names.has(OWNER_MESSAGES_INDEX) &&
    names.has(UNDECIDED_MESSAGES_TABLE) &&
    REMOVED_TABLES.every((name) => !names.has(name))
  );
});

/** Nuko's schema, kept idempotent and outside upstream's numbered migrations (SPEC rule 2). */
export const ensureNukoSchema = Effect.fn("ensureNukoSchema")(function* () {
  // Read first: a current schema must not take the write lock a running server holds.
  if (yield* nukoSchemaIsCurrent()) return;
  const sql = yield* SqlClient.SqlClient;
  // Only runs with an explicit manual continuation need a reverse lookup entry.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_manual_continuation_idx
    ON orchestration_v2_projection_runs(thread_id, (${sql.literal(MANUAL_CONTINUATION_SOURCE)}), ordinal)
    WHERE (${sql.literal(MANUAL_CONTINUATION_SOURCE)}) IS NOT NULL
  `;
  // Keep the expressions identical to the worker query in nuko/memory/HistorySearchService.ts.
  // Only rows with an owner are indexed, so unrelated thread queries never choose these indexes.
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_projection_threads_parent_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.lineage.parentThreadId'))
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_projection_threads_group_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.groupedUnderThreadId'))
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.groupedUnderThreadId') IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_projection_threads_bots_idx
    ON orchestration_v2_projection_threads(created_at, thread_id, title)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.botConfig') IS NOT NULL
      AND json_extract(payload_json, '$.botConfig.standbyOf') IS NULL
  `;
  const continues = sql.literal(continuesRunOf("payload_json"));
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_projection_runs_continues_idx
    ON orchestration_v2_projection_runs(${continues})
    WHERE json_valid(payload_json) AND ${continues} IS NOT NULL
  `;
  // Durable outbox for Bot-to-user replies (`turn_reply`, `send_to_user`, `question` cards).
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_user_delivery_outbox (
      delivery_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      run_id TEXT,
      source_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      thread_delivered_at TEXT,
      push_delivered_at TEXT,
      pushed_tokens_json TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_user_delivery_outbox_pending_idx
    ON nuko_user_delivery_outbox(next_retry_at)
    WHERE thread_delivered_at IS NULL OR push_delivered_at IS NULL
  `;
  yield* ensureLaterNotices(sql);
  yield* ensureUnwatchedWorkers(sql);
  yield* ensureOwnerMessagesIndex(sql);
  yield* ensureUndecidedMessages(sql);
  // Dropping a table drops its indexes and any rows left in it.
  for (const table of REMOVED_TABLES) yield* sql`DROP TABLE IF EXISTS ${sql(table)}`;
});
