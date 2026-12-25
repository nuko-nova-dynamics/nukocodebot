import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "moveBefore places a queued item immediately before its target across intervening items",
  () =>
    Effect.gen(function* () {
      const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const threadId = ThreadId.make("thread:move-before");
      const runId = RunId.make("run:move-before");
      const peerOpener = TurnItemId.make("item:peer-opener");
      const humanSteer = TurnItemId.make("item:human-steer");
      const peerReply = TurnItemId.make("item:peer-reply");
      const humanThinking = TurnItemId.make("item:human-thinking");
      const humanReply = TurnItemId.make("item:human-reply");

      const openerOrd = yield* positions.allocate({
        threadId,
        turnItemId: peerOpener,
        runId,
        runOrdinal: 1,
        placement: "run_start",
      });
      const steerOrd = yield* positions.allocate({
        threadId,
        turnItemId: humanSteer,
        runId,
        runOrdinal: 1,
      });
      const peerReplyOrd = yield* positions.allocate({
        threadId,
        turnItemId: peerReply,
        runId,
        runOrdinal: 1,
      });
      const thinkingOrd = yield* positions.allocate({
        threadId,
        turnItemId: humanThinking,
        runId,
        runOrdinal: 1,
      });
      const humanReplyOrd = yield* positions.allocate({
        threadId,
        turnItemId: humanReply,
        runId,
        runOrdinal: 1,
      });
      assert.deepEqual(
        [openerOrd, steerOrd, peerReplyOrd, thinkingOrd, humanReplyOrd],
        [1_000_000, 1_000_001, 1_000_002, 1_000_003, 1_000_004],
      );

      const moved = yield* positions.moveBefore({
        threadId,
        turnItemId: humanSteer,
        beforeTurnItemId: humanThinking,
        runId,
        runOrdinal: 1,
      });
      assert.equal(moved.ordinal, 1_000_003);
      assert.isUndefined(moved.parkedOrdinal);
      // Highest ordinal shifts first so replay updates never collide on UNIQUE(thread_id, ordinal).
      assert.deepEqual(moved.shifted, [
        { turnItemId: humanReply, ordinal: 1_000_005 },
        { turnItemId: humanThinking, ordinal: 1_000_004 },
      ]);

      // Repeating moveBefore when already immediately before the target is a no-op.
      const repeated = yield* positions.moveBefore({
        threadId,
        turnItemId: humanSteer,
        beforeTurnItemId: humanThinking,
        runId,
        runOrdinal: 1,
      });
      assert.deepEqual(repeated, { ordinal: 1_000_003, shifted: [] });

      // New allocations continue after the shifted maximum.
      const next = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:after-human-reply"),
        runId,
        runOrdinal: 1,
      });
      assert.equal(next, 1_000_006);
    }).pipe(Effect.provide(layerTest)),
);
