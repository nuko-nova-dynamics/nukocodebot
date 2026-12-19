import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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

const seedDroppedPromptContinuation = Effect.fn(
  "restartContinuationTest.seedDroppedPromptContinuation",
)(function* (
  threadId: ThreadId,
  sourceId: RunId,
  continuationId: RunId,
  ordinal: number,
  base: number,
) {
  const now = DateTime.makeUnsafe(base);
  const attemptId = RunAttemptId.make(`attempt:${continuationId}`);
  const continuation = makeRun(threadId, continuationId, now, {
    ordinal,
    status: "failed",
    activeAttemptId: attemptId,
    completedAt: now,
    restartContinuationOfRunId: sourceId,
  });
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      runEvent(`event:continuation:${continuationId}`, "run.created", continuation, now),
      {
        id: EventId.make(`event:turn:${continuationId}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`turn:${continuationId}`),
          providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
          nodeId: NodeId.make(`node:${continuationId}`),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal,
          status: "failed",
          startedAt: now,
          completedAt: now,
          promptDropped: true,
        },
      },
    ],
  });
  return continuation;
});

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

  it.effect(
    "keeps a started continuation with a dropped prompt pending until retries are exhausted",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:restart-continuation-dropped-prompt");
        const sourceId = RunId.make("run:restart-continuation-dropped-source");
        const firstId = RunId.make("run:restart-continuation-dropped-first");
        const secondId = RunId.make("run:restart-continuation-dropped-second");
        const thirdId = RunId.make("run:restart-continuation-dropped-third");
        const base = Date.UTC(2026, 11, 1, 12);
        const now = DateTime.makeUnsafe(base);
        const eventSink = yield* EventSink.EventSinkV2;
        const source = makeRun(threadId, sourceId, now, { ordinal: 1 });
        yield* eventSink.write({
          events: [
            threadCreatedEvent(`event:create:${threadId}`, makeThread(threadId, now), now),
            runEvent(`event:source:${sourceId}`, "run.created", source, now),
          ],
        });
        const stateOf = yield* makeRestartContinuationState;
        const first = yield* seedDroppedPromptContinuation(threadId, sourceId, firstId, 2, base);
        yield* TestClock.setTime(base + 59_999);
        assert.strictEqual((yield* stateOf(first)).state, "pending");
        const second = yield* seedDroppedPromptContinuation(threadId, firstId, secondId, 3, base);
        assert.strictEqual((yield* stateOf(first)).state, "pending");
        assert.strictEqual((yield* stateOf(second)).state, "pending");
        const third = yield* seedDroppedPromptContinuation(threadId, secondId, thirdId, 4, base);
        assert.strictEqual((yield* stateOf(second)).state, "failed");
        assert.strictEqual((yield* stateOf(third)).state, "failed");
      }),
  );
});
