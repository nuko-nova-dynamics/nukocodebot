import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  makePersistenceLayers,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  makeRestartContinuationState,
  makeRestartContinuationWithdraw,
} from "./restartContinuation.ts";

const { layerAll: layerTest } = makePersistenceLayers();

const seedFailedContinuation = Effect.fn("restartContinuationTest.seedFailedContinuation")(
  function* (threadId: ThreadId, sourceId: RunId, continuationId: RunId, base: number) {
    const now = DateTime.makeUnsafe(base);
    const source = makeRun(threadId, sourceId, now, { ordinal: 1 });
    const continuation = makeRun(threadId, continuationId, now, {
      ordinal: 2,
      status: "failed",
      startedAt: null,
      completedAt: now,
      restartContinuationOfRunId: sourceId,
    });
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [
        threadCreatedEvent(`event:create:${threadId}`, makeThread(threadId, now), now),
        runEvent(`event:source:${sourceId}`, "run.created", source, now),
        runEvent(`event:continuation:${continuationId}`, "run.created", continuation, now),
      ],
    });
    return continuation;
  },
);

it.layer(layerTest)("restart continuation state", (it) => {
  it.effect("withdraws an overdue continuation retry so a late retry cannot start", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart-continuation-overdue");
      const sourceId = RunId.make("run:restart-continuation-source");
      const continuationId = RunId.make("run:restart-continuation-failed");
      const base = Date.UTC(2026, 11, 1, 12);
      const continuation = yield* seedFailedContinuation(threadId, sourceId, continuationId, base);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const stateOf = yield* makeRestartContinuationState;
      yield* TestClock.setTime(base + 119_999);
      assert.strictEqual((yield* stateOf(continuation)).state, "pending");
      yield* TestClock.setTime(base + 120_000);
      assert.strictEqual((yield* stateOf(continuation)).state, "failed");
      const retired = yield* outbox.get(`effect:restart-continuation:${continuationId}`);
      assert.isTrue(Option.exists(retired, (effect) => effect.status === "cancelled"));
      yield* outbox.enqueue([
        {
          id: `effect:restart-continuation:${continuationId}`,
          commandId: CommandId.make("command:late-continuation-retry"),
          threadId,
          request: { type: "provider-runtime.continue", sourceRunId: continuationId },
        },
      ]);
      const late = yield* outbox.get(`effect:restart-continuation:${continuationId}`);
      assert.isTrue(Option.exists(late, (effect) => effect.status === "cancelled"));
      assert.strictEqual((yield* stateOf(continuation)).state, "failed");
    }),
  );

  it.effect("keeps a retry that was written before the deadline pending", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart-continuation-pending");
      const sourceId = RunId.make("run:restart-continuation-pending-source");
      const continuationId = RunId.make("run:restart-continuation-pending-failed");
      const base = Date.UTC(2026, 11, 1, 12);
      const continuation = yield* seedFailedContinuation(threadId, sourceId, continuationId, base);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const stateOf = yield* makeRestartContinuationState;
      const withdraw = yield* makeRestartContinuationWithdraw;
      yield* outbox.enqueue([
        {
          id: `effect:restart-continuation:${continuationId}`,
          commandId: CommandId.make("command:pending-continuation-retry"),
          threadId,
          request: { type: "provider-runtime.continue", sourceRunId: continuationId },
        },
      ]);
      yield* TestClock.setTime(base + 120_000);
      assert.strictEqual((yield* stateOf(continuation)).state, "pending");
      const retry = yield* outbox.get(`effect:restart-continuation:${continuationId}`);
      assert.isTrue(Option.exists(retry, (effect) => effect.status === "pending"));
      yield* withdraw(threadId, continuationId);
      const withdrawn = yield* outbox.get(`effect:restart-continuation:${continuationId}`);
      assert.isTrue(Option.exists(withdrawn, (effect) => effect.status === "pending"));
    }),
  );
});
