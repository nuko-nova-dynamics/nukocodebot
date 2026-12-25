import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  TEST_PROVIDER_DRIVER,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { makeNukoReadWithTheStart, makeNukoStillUnread } from "./readWithTheStart.ts";

const firstWrite = Effect.fnUntraced(function* (threadId: ThreadId) {
  const now = yield* DateTime.now;
  const runId = RunId.make("run:first-write");
  return [
    threadCreatedEvent("event:thread", makeThread(threadId, now)),
    runEvent("event:run", "run.created", makeRun(threadId, runId, now)),
    {
      id: EventId.make("event:turn"),
      type: "provider-turn.updated" as const,
      threadId,
      runId,
      driver: TEST_PROVIDER_DRIVER,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("turn:first-write"),
        providerThreadId: ProviderThreadId.make("provider-thread:first-write"),
        nodeId: NodeId.make("node:first-write"),
        runAttemptId: RunAttemptId.make("attempt:first-write"),
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      },
    },
  ];
});
const threadId = ThreadId.make("thread:first-write");

it.effect("saves a new thread's first write when that already has a provider turn", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* sink.write({ events: yield* firstWrite(threadId) });
    const { runs, providerTurns } = yield* store.getThreadRecords(threadId, [
      "runs",
      "providerTurns",
    ]);
    assert.deepEqual([runs.length, providerTurns.length], [1, 1]);
  }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
);

it.effect("passes every event on when its own lookup fails", () =>
  Effect.gen(function* () {
    const events = yield* firstWrite(threadId);
    const broken = () => Effect.fail("the database is broken");
    const readWithTheStart = makeNukoReadWithTheStart(broken as never, {
      getTurnItem: () => Effect.succeed(null),
    });
    assert.deepEqual(yield* readWithTheStart(events), events);
  }),
);

it.effect("sends nothing again while it cannot tell whether the turn read it", () =>
  Effect.gen(function* () {
    const broken = () => Effect.fail("the database is broken");
    const stillUnread = makeNukoStillUnread(broken as never, () => Effect.void);
    const waited = {
      type: "user_message",
      inputIntent: "promoted_queued_to_steer",
      status: "pending",
      providerTurnId: null,
      runId: RunId.make("run:first-write"),
    };
    assert.isFalse(yield* stillUnread(waited as never));
    assert.isTrue(yield* stillUnread({ ...waited, inputIntent: "steer" } as never));
  }),
);
