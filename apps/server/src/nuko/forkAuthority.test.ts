import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeDynamicToolItem,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { nukoForcePortableFork, nukoForkIsTypedByPerson } from "./forkAuthority.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

type MessageFields = Partial<Extract<OrchestrationV2TurnItem, { type: "user_message" }>>;

const message = (fields: MessageFields): OrchestrationV2TurnItem => ({
  id: TurnItemId.make("item:message"),
  threadId: ThreadId.make("thread:source"),
  runId: RunId.make("run:source"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "user_message",
  messageId: MessageId.make("message:source"),
  inputIntent: "turn_start",
  text: "Use the colors.",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  ...fields,
});

const forced = (...history: ReadonlyArray<OrchestrationV2TurnItem>) =>
  nukoForcePortableFork({ execution: "native_fork", history });

describe("nukoForcePortableFork", () => {
  it("keeps a native fork when every message was typed by the person on a client", () => {
    expect(forced(message({}), message({ creationSource: "mobile" }))).toBe(false);
  });

  it("forces a portable fork for a server-created user message", () => {
    expect(forced(message({}), message({ creationSource: "server" }))).toBe(true);
  });

  it("forces a portable fork for a Bot's message", () => {
    expect(
      forced(
        message({
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:bot"),
          nukoBotTurn: { bot: "Nico", actsForMe: true },
        }),
      ),
    ).toBe(true);
  });

  it("forces a portable fork for a person-sourced message that carries a Bot sender", () => {
    expect(forced(message({ nukoBotTurn: { bot: "Nico", actsForMe: true } }))).toBe(true);
  });

  it("leaves a fork that is already portable alone", () => {
    expect(
      nukoForcePortableFork({
        execution: "portable_context",
        history: [message({ creationSource: "server" })],
      }),
    ).toBe(false);
  });
});

const layerStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const sourceId = ThreadId.make("thread:source");
const firstRunId = RunId.make("run:first");
const lastRunId = RunId.make("run:last");
const TOOL_ROWS = 300;

const createFork = Effect.fn("createFork")(function* (
  threadId: ThreadId,
  from: ThreadId,
  runId: RunId,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const fork = makeThread(threadId, now, { forkedFrom: { type: "run", threadId: from, runId } });
  yield* store.apply(threadCreatedEvent(`event:${threadId}`, fork));
  return fork;
});

const createSourceWithEarlyMessage = Effect.fn("createSourceWithEarlyMessage")(function* (
  early: MessageFields,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply(threadCreatedEvent("event:source", makeThread(sourceId, now)));
  for (const [index, runId] of [firstRunId, lastRunId].entries()) {
    yield* store.apply(
      runEvent(
        `event:${runId}`,
        "run.created",
        makeRun(sourceId, runId, now, { ordinal: index + 1 }),
      ),
    );
  }
  yield* store.apply(
    turnItemUpdatedEvent(
      "event:early",
      message({ threadId: sourceId, runId: firstRunId, ordinal: 1, ...early }),
    ),
  );
  for (let index = 0; index < TOOL_ROWS; index++) {
    yield* store.apply(
      turnItemUpdatedEvent(
        `event:tool:${index}`,
        makeDynamicToolItem(sourceId, TurnItemId.make(`item:tool:${index}`), now, {
          runId: lastRunId,
          ordinal: index + 2,
        }),
      ),
    );
  }
  const items = yield* store.getBoundedHandoffItems(sourceId, [firstRunId, lastRunId]);
  expect(items.some((item) => "unread" in item)).toBe(true);
});

const createForkOfFork = Effect.fn("createForkOfFork")(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const middle = yield* createFork(ThreadId.make("thread:middle"), sourceId, lastRunId);
  const runId = RunId.make("run:middle");
  yield* store.apply(runEvent("event:run:middle", "run.created", makeRun(middle.id, runId, now)));
  yield* store.apply(
    turnItemUpdatedEvent(
      "event:middle-message",
      message({
        id: TurnItemId.make("item:middle"),
        messageId: MessageId.make("message:middle"),
        threadId: middle.id,
        runId,
        creationSource: "mobile",
      }),
    ),
  );
  return yield* createFork(ThreadId.make("thread:fork-of-fork"), middle.id, runId);
});

const typedByPerson = Effect.fn("typedByPerson")(function* (
  fork: Parameters<typeof nukoForkIsTypedByPerson>[1],
) {
  return yield* nukoForkIsTypedByPerson(yield* ProjectionStore.ProjectionStoreV2, fork);
});

const notThePersons: ReadonlyArray<{ readonly from: string; readonly early: MessageFields }> = [
  {
    from: "a Bot",
    early: {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: ThreadId.make("thread:bot"),
      nukoBotTurn: { bot: "Nico", actsForMe: true },
    },
  },
  {
    from: "another thread",
    early: {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: ThreadId.make("thread:other"),
    },
  },
];

describe("nukoForkIsTypedByPerson", () => {
  it.effect.each(notThePersons)(
    "refuses a fork whose source has an early message from $from behind unread tool rows",
    ({ early }) =>
      Effect.gen(function* () {
        yield* createSourceWithEarlyMessage(early);
        const fork = yield* createFork(ThreadId.make("thread:fork"), sourceId, lastRunId);
        expect(yield* typedByPerson(fork)).toBe(false);
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect.each(notThePersons)(
    "refuses a fork of a fork whose first source has an early message from $from",
    ({ early }) =>
      Effect.gen(function* () {
        yield* createSourceWithEarlyMessage(early);
        expect(yield* typedByPerson(yield* createForkOfFork())).toBe(false);
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect.each(["web", "mobile"] as const)(
    "allows both forks of the same history when the person typed every message, first on %s",
    (creationSource) =>
      Effect.gen(function* () {
        yield* createSourceWithEarlyMessage({ creationSource });
        const fork = yield* createFork(ThreadId.make("thread:fork"), sourceId, lastRunId);
        expect(yield* typedByPerson(fork)).toBe(true);
        expect(yield* typedByPerson(yield* createForkOfFork())).toBe(true);
      }).pipe(Effect.provide(layerStore)),
  );
});
