import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "./botWakeBatch.ts";

const bot = ThreadId.make("bot");
const wake = (key: string) => ({
  key,
  text: `Watch update ${key}.`,
  notification: {
    source: { kind: "system" as const },
    outcome: "completed" as const,
    summary: key,
  },
});

it.effect("a batch cut short by a crash is sent again under its first id", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* ensureBotWakeBatch(sql);
    const batches = makeBotWakeBatch(sql);
    yield* batches.queue(bot, wake("a"), 1);
    yield* batches.queue(bot, wake("b"), 2);
    const first = yield* batches.next(bot, "one", new Set());
    // The send went out and the server stopped before it was marked; a later wake waits its turn.
    yield* batches.queue(bot, wake("c"), 3);
    const again = yield* batches.next(bot, "two", new Set());
    assert.strictEqual(again?.id, first?.id);
    assert.deepStrictEqual(again?.keys, ["a", "b"]);
    yield* batches.sent(again!.id, 4);
    const next = yield* batches.next(bot, "three", new Set());
    assert.deepStrictEqual([next?.id, next?.keys], ["c", ["c"]]);
    assert.isTrue(yield* batches.sentAny(["a"]));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("ends held for a batch watch that no longer exists go out on the next sweep", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* ensureBotWakeBatch(sql);
    const batches = makeBotWakeBatch(sql);
    yield* batches.queue(bot, wake("held"), 1, "watch:gone");
    assert.strictEqual(yield* batches.next(bot, "one", new Set()), undefined);
    yield* batches.overdue(0);
    assert.deepStrictEqual((yield* batches.next(bot, "two", new Set()))?.keys, ["held"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a wake table from an earlier build gets the columns it lacks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      CREATE TABLE nuko_bot_wakes (
        wake_key TEXT NOT NULL PRIMARY KEY, bot_thread_id TEXT NOT NULL, text TEXT NOT NULL,
        notification_json TEXT NOT NULL, queued_at INTEGER NOT NULL, batch_id TEXT, sent_at INTEGER
      )
    `;
    yield* ensureBotWakeBatch(sql);
    const batches = makeBotWakeBatch(sql);
    yield* batches.queue(bot, wake("a"), 1);
    assert.deepStrictEqual((yield* batches.next(bot, "one", new Set()))?.keys, ["a"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
