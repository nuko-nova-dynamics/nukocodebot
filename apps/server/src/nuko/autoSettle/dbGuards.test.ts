import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ensureCheckBacksTable } from "../checkBacks/store.ts";
import { hasActiveBotWait, loadSweepAuxLocks } from "./dbGuards.ts";

it.effect("a pending check-back waiting on a thread blocks auto-settling that thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureCheckBacksTable(sql);
    const until = JSON.stringify({ type: "thread_idle", threadId: "worker-1" });
    yield* sql`
      INSERT INTO nuko_check_backs (check_back_id, bot_thread_id, run_at, note, state, set_by, created_at, wake_id, until_json)
      VALUES ('cb-1', 'bot-1', '2026-12-20T00:00:00.000Z', 'Review the worker.', 'scheduled', 'bot', '2026-12-12T00:00:00.000Z', 'wake-1', ${until})
    `;
    assert.isTrue(yield* hasActiveBotWait(sql, "bot-1", "worker-1"));
    assert.isFalse(yield* hasActiveBotWait(sql, "bot-1", "worker-2"));

    const locks = yield* loadSweepAuxLocks(sql);
    assert.isTrue(locks.hasActiveBotWait("bot-1", "worker-1"));
    assert.isFalse(locks.hasActiveBotWait("bot-1", "worker-2"));

    yield* sql`UPDATE nuko_check_backs SET state = 'sent'`;
    assert.isFalse(yield* hasActiveBotWait(sql, "bot-1", "worker-1"));
    const refreshed = yield* loadSweepAuxLocks(sql);
    assert.isFalse(refreshed.hasActiveBotWait("bot-1", "worker-1"));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("loadSweepAuxLocks batches all lock guards and fails closed on broken tables", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureCheckBacksTable(sql);
    yield* sql`CREATE TABLE nuko_worker_held_ends (thread_id TEXT PRIMARY KEY, held INTEGER NOT NULL)`;
    yield* sql`CREATE TABLE nuko_bot_questions (question_id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, status TEXT NOT NULL, source_json TEXT)`;
    yield* sql`CREATE TABLE nuko_open_work (id TEXT PRIMARY KEY, bot_thread_id TEXT NOT NULL, state TEXT NOT NULL)`;

    yield* sql`INSERT INTO nuko_worker_held_ends VALUES ('w-held', 1), ('w-free', 0)`;
    yield* sql`
      INSERT INTO nuko_thread_reminders (check_back_id, bot_thread_id, target_thread_id, run_at, note, state, set_by, created_at, wake_id, until_json)
      VALUES ('rem-1', 'bot-1', 'w-rem', '2026-12-20T00:00:00.000Z', 'Check', 'scheduled', 'bot', '2026-12-12T00:00:00.000Z', 'wake-1', ${JSON.stringify({ type: "thread_idle", threadId: "w-wait" })})
    `;
    yield* sql`INSERT INTO nuko_bot_questions VALUES ('q-1', 'bot-1', 'open', '{"threadId":"w-question"}')`;
    yield* sql`INSERT INTO nuko_open_work VALUES ('launch:1', 'w-launcher', 'claimed'), ('ow-1', 'w-other', 'reported')`;

    const locks = yield* loadSweepAuxLocks(sql);
    assert.isTrue(locks.hasHeldEnd("w-held"));
    assert.isFalse(locks.hasHeldEnd("w-free"));
    assert.isTrue(locks.hasPendingReminder("w-rem"));
    assert.isFalse(locks.hasPendingReminder("w-free"));
    assert.isTrue(locks.hasActiveBotWait("bot-1", "w-wait"));
    assert.isFalse(locks.hasActiveBotWait("bot-1", "w-free"));
    assert.isTrue(locks.hasOpenBotQuestion("bot-1", "w-question"));
    assert.isFalse(locks.hasOpenBotQuestion("bot-2", "w-question"));
    assert.isTrue(locks.hasLaunchClaim("w-launcher"));
    assert.isFalse(locks.hasLaunchClaim("w-other"));

    locks.markLaunchClaimOwner("w-other");
    assert.isTrue(locks.hasLaunchClaim("w-other"));

    yield* sql`DROP TABLE nuko_worker_held_ends`;
    yield* sql`CREATE VIEW nuko_worker_held_ends AS SELECT 'bad' AS wrong_col`;
    const broken = yield* loadSweepAuxLocks(sql);
    assert.isTrue(broken.hasHeldEnd("w-free"));
    assert.isFalse(broken.hasPendingReminder("w-free"));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
