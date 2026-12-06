import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { MANUAL_CONTINUATION_SOURCE } from "../orchestration-v2/manualContinuationLookup.ts";
import { reconciledV2PreviewHistory } from "../persistence/reconcileV2PreviewMigration.ts";

type MigrationRow = { readonly id: number; readonly name: string };

/**
 * The last migration this build shares with upstream. Nuko's 127 and 128 follow it here; upstream
 * later used both ids, and the upstream catch-up build releases Nuko's two ledger rows and runs
 * upstream's 127 onward instead.
 */
export const SHARED_MIGRATION_HISTORY_THROUGH = 126;

/** Nuko's migrations after the shared history, as this build records them. */
const NUKO_SUFFIX: ReadonlyArray<MigrationRow> = [
  { id: 127, name: "ManualContinuationLookup" },
  { id: 128, name: "DropUnusedNukoAuditTables" },
];

/** Upstream's migrations after the shared history, as the catch-up build records them. */
export const UPSTREAM_SUFFIX: ReadonlyArray<MigrationRow> = [
  { id: 127, name: "ScheduledRunPromptIndex" },
  { id: 128, name: "RunRestartContinuationIndex" },
  { id: 129, name: "PendingSettleScripts" },
  { id: 130, name: "CleanMessageSearchIndex" },
  { id: 131, name: "WorkflowRunResultPreviews" },
];

const isPrefixOf = (rows: ReadonlyArray<MigrationRow>, suffix: ReadonlyArray<MigrationRow>) =>
  rows.length <= suffix.length &&
  rows.every((row, index) => row.id === suffix[index]!.id && row.name === suffix[index]!.name);

// By name at any id: an upstream migration recorded out of place is still upstream's.
const isUpstreamRow = (row: MigrationRow) =>
  UPSTREAM_SUFFIX.some((upstream) => upstream.name === row.name);

export type MigrationSuffix =
  /** Nothing after the shared history, Nuko's own rows, or a history the normal checks judge. */
  | { readonly type: "nuko" }
  /** A contiguous prefix of upstream's suffix, written by the catch-up build. */
  | { readonly type: "upstream"; readonly rows: ReadonlyArray<MigrationRow> }
  /** A history this build refuses before writing anything; one entry per offending row. */
  | { readonly type: "mixed"; readonly rows: ReadonlyArray<string> };

/**
 * Classifies the ledger as the V2 preview reconcile would leave it, before that reconcile or any
 * migration writes. Refused: a wrong name at a V2 id through 126, an upstream name anywhere but an
 * exact upstream prefix after 126. Site-local names below the V2 ids stay allowed, as on main.
 */
function classifyMigrationSuffix(
  history: ReadonlyArray<MigrationRow>,
  shared: SharedMigrations,
  throughId = SHARED_MIGRATION_HISTORY_THROUGH,
): MigrationSuffix {
  const limit = Math.min(throughId, SHARED_MIGRATION_HISTORY_THROUGH);
  // A preview history the reconcile itself rejects is judged as recorded, and refused here.
  const reconciled = reconciledV2PreviewHistory(history) ?? history;
  const wrongShared = reconciled
    .filter((row) =>
      row.id < shared.firstCheckedId
        ? isUpstreamRow(row)
        : row.id <= limit && shared.names.get(row.id) !== row.name,
    )
    .map((row) => `${row.id}_${shared.names.get(row.id) ?? "(none)"} (recorded: ${row.name})`);
  if (wrongShared.length > 0) return { type: "mixed", rows: wrongShared };
  const later = history
    .filter((row) => row.id > SHARED_MIGRATION_HISTORY_THROUGH)
    .toSorted((a, b) => a.id - b.id);
  if (later.length === 0 || isPrefixOf(later, NUKO_SUFFIX)) return { type: "nuko" };
  if (isPrefixOf(later, UPSTREAM_SUFFIX)) return { type: "upstream", rows: later };
  if (later.some(isUpstreamRow))
    return { type: "mixed", rows: later.map((row) => `${row.id}_${row.name}`) };
  return { type: "nuko" };
}

/** This build's names for its V2 ids through 126, and the first V2 id. */
export interface SharedMigrations {
  readonly names: ReadonlyMap<number, string>;
  readonly firstCheckedId: number;
}

/** Reads and classifies the ledger, without writing. */
export const readMigrationSuffix = Effect.fn("readMigrationSuffix")(function* (
  shared: SharedMigrations,
  throughId?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { type: "nuko" } satisfies MigrationSuffix;
  const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return classifyMigrationSuffix(
    recorded.map((row) => ({ id: row.migration_id, name: row.name })),
    shared,
    throughId,
  );
});

const MANUAL_CONTINUATION_INDEX = "orchestration_v2_projection_runs_manual_continuation_idx";
const REMOVED_AUDIT_TABLES = ["nuko_push_decision_audit", "nuko_linked_cancel_audit"] as const;

/** Whether Nuko's two schema changes are already in place, read without the write lock. */
export const nukoSchemaIsCurrent = Effect.fn("nukoSchemaIsCurrent")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN (${MANUAL_CONTINUATION_INDEX}, ${REMOVED_AUDIT_TABLES[0]}, ${REMOVED_AUDIT_TABLES[1]})
  `;
  const names = new Set(present.map((row) => row.name));
  return (
    names.has(MANUAL_CONTINUATION_INDEX) && REMOVED_AUDIT_TABLES.every((name) => !names.has(name))
  );
});

/**
 * Nuko's migrations 127 and 128 as idempotent statements, for a database whose ledger holds
 * upstream's 127 onward and so will never run them by number.
 */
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
  // Write-only audit tables left behind by removed Nuko diagnostic flushers.
  yield* sql`DROP TABLE IF EXISTS nuko_push_decision_audit`;
  yield* sql`DROP TABLE IF EXISTS nuko_linked_cancel_audit`;
});
