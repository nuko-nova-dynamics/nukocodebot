/**
 * Protected regression tests: batched Bot wakes survive a crash, release held worker ends, and
 * collapse duplicates without losing distinct runs.
 */
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../../botWakeBatch.ts";
import { bot, wake } from "../../botWakeBatch.testkit.ts";

// Regression for 6405946bbd: https://github.com/nuko-nova-dynamics/nuko/commit/6405946bbd
it.effect("6405946bbd a batch cut short by a crash is sent again under its first id", () =>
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

// Regression for c776b9d217: https://github.com/nuko-nova-dynamics/nuko/commit/c776b9d217
it.effect(
  "c776b9d217 ends held for a batch watch that no longer exists go out on the next sweep",
  () =>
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

// Regression for c776b9d217: https://github.com/nuko-nova-dynamics/nuko/commit/c776b9d217
it.effect("c776b9d217 a wake table from an earlier build gets the columns it lacks", () =>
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

// Regression for #645: https://github.com/nuko-nova-dynamics/nuko/pull/645
it.effect(
  "#645 collapses duplicate notifications for the same run while preserving distinct runs and folded replies",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* ensureBotWakeBatch(sql);
      const batches = makeBotWakeBatch(sql);
      const worker = {
        environmentId: EnvironmentId.make("env:spare-box"),
        threadId: ThreadId.make("thread:worker-1"),
      };
      yield* batches.queue(
        bot,
        {
          key: "linked:env:spare-box:worker-1:run:1",
          text: "Linked worker's turn completed.",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "run:1" },
        },
        1,
        undefined,
        worker,
        worker,
        false,
      );
      assert.isTrue(yield* batches.hasAny(["linked:env:spare-box:worker-1:run:1"]));
      assert.isFalse(yield* batches.sentAny(["linked:env:spare-box:worker-1:run:1"]));

      yield* batches.queue(
        bot,
        {
          key: "linked:env:spare-box:worker-1:run:1@after:5",
          text: "Linked worker's turn completed (newer snapshot).",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "run:1" },
        },
        2,
        undefined,
        worker,
        worker,
        false,
      );
      const batch = yield* batches.next(bot, "batch-1", new Set());
      assert.isDefined(batch);
      assert.deepStrictEqual(batch?.keys, [
        "linked:env:spare-box:worker-1:run:1",
        "linked:env:spare-box:worker-1:run:1@after:5",
      ]);
      assert.strictEqual(batch?.supersededCount, 1);
      assert.strictEqual(batch?.text, "Linked worker's turn completed (newer snapshot).");

      // Distinct terminal outcomes (failed then completed) are both preserved.
      yield* batches.sent(batch!.id, 3);
      yield* batches.queue(
        bot,
        {
          key: "run:3-failed",
          text: "Watch update failed.",
          notification: { source: { kind: "system" }, outcome: "failed", summary: "failed" },
        },
        4,
        undefined,
        worker,
        worker,
        false,
      );
      yield* batches.queue(bot, wake("run:4-completed"), 5, undefined, worker, worker, false);
      const mixed = yield* batches.next(bot, "batch-2", new Set());
      assert.isDefined(mixed);
      assert.include(mixed!.text, "Watch update failed.");
      assert.include(mixed!.text, "Watch update run:4-completed.");
      yield* batches.sent(mixed!.id, 6);

      // Collapsing duplicate completions for the same run followed by failed:C renders the newest
      // completion (carrying folded unread-reply lines) and C while marking all 3 keys sent.
      yield* batches.queue(
        bot,
        {
          key: "linked:env:spare-box:worker-1:run:5",
          text: [
            "Linked worker's turn completed.",
            "Earlier reply in run 1. The worker replied to your message. Read that reply and tell Alex the answer if he is waiting for it.",
          ].join("\n"),
          notification: { source: { kind: "system" }, outcome: "completed", summary: "run:5" },
        },
        7,
        undefined,
        worker,
        worker,
        false,
      );
      yield* batches.queue(
        bot,
        {
          key: "linked:env:spare-box:worker-1:run:5@after:9",
          text: "Linked worker's turn completed.",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "run:5" },
        },
        8,
        undefined,
        worker,
        worker,
        false,
      );
      yield* batches.queue(
        bot,
        {
          key: "run:7-failed",
          text: "Watch update run:7-failed.",
          notification: { source: { kind: "system" }, outcome: "failed", summary: "run:7" },
        },
        9,
        undefined,
        worker,
        worker,
        false,
      );
      const perOutcome = yield* batches.next(bot, "batch-3", new Set());
      assert.isDefined(perOutcome);
      assert.deepStrictEqual(perOutcome!.keys, [
        "linked:env:spare-box:worker-1:run:5",
        "linked:env:spare-box:worker-1:run:5@after:9",
        "run:7-failed",
      ]);
      assert.strictEqual(perOutcome!.supersededCount, 1);
      assert.include(perOutcome!.text, "Linked worker's turn completed.");
      assert.include(perOutcome!.text, "Earlier reply in run 1.");
      assert.include(perOutcome!.text, "Watch update run:7-failed.");
      yield* batches.sent(perOutcome!.id, 10);

      // Two distinct completed runs with colon-separated production run IDs and distinct replies
      // both survive in the same batch.
      yield* batches.queue(
        bot,
        {
          key: `run:run:thread:worker-1:ordinal:1:${bot}`,
          text: "Run 1 finished: fixed auth. Alex corrected: use OAuth2.",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "run:1" },
        },
        11,
        undefined,
        worker,
        worker,
        false,
      );
      yield* batches.queue(
        bot,
        {
          key: `run:run:thread:worker-1:ordinal:2:${bot}`,
          text: "Run 2 finished: updated tests.",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "run:2" },
        },
        12,
        undefined,
        worker,
        worker,
        false,
      );
      const distinctRuns = yield* batches.next(bot, "batch-4", new Set());
      assert.isDefined(distinctRuns);
      assert.include(distinctRuns!.text, "Alex corrected: use OAuth2.");
      assert.include(distinctRuns!.text, "Run 2 finished: updated tests.");
      assert.strictEqual(distinctRuns!.supersededCount ?? 0, 0);
      yield* batches.sent(distinctRuns!.id, 13);

      // Distinct run IDs never collapse even when their notification text is identical.
      const sameText = "Linked worker's turn completed.";
      yield* batches.queue(
        bot,
        {
          key: JSON.stringify([
            "env:spare-box",
            "thread:worker-1",
            bot,
            "run:run:thread:w:ordinal:3",
          ]),
          text: sameText,
          notification: { source: { kind: "system" }, outcome: "completed", summary: "done" },
        },
        14,
        undefined,
        worker,
        worker,
        false,
      );
      yield* batches.queue(
        bot,
        {
          key: JSON.stringify([
            "env:spare-box",
            "thread:worker-1",
            bot,
            "run:run:thread:w:ordinal:4",
          ]),
          text: sameText,
          notification: { source: { kind: "system" }, outcome: "completed", summary: "done" },
        },
        15,
        undefined,
        worker,
        worker,
        false,
      );
      const distinctSameText = yield* batches.next(bot, "batch-5", new Set());
      assert.isDefined(distinctSameText);
      assert.strictEqual(distinctSameText!.supersededCount ?? 0, 0);
      assert.strictEqual(distinctSameText!.coalescedCount, 1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
