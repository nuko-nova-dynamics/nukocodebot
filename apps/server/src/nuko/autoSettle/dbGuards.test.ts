import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ensureCheckBacksTable } from "../checkBacks/store.ts";
import { hasActiveBotWait } from "./dbGuards.ts";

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

    yield* sql`UPDATE nuko_check_backs SET state = 'sent'`;
    assert.isFalse(yield* hasActiveBotWait(sql, "bot-1", "worker-1"));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
