import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeMemoryGuardThreads } from "./memoryGuardThreads.ts";

describe("memory guard threads", () => {
  it.effect("protects an agent most when its rank cannot be read in time", () =>
    Effect.gen(function* () {
      const threads = makeMemoryGuardThreads({
        getThreadShell: () => Effect.never,
        getThreadRecords: () => Effect.never,
        sendToThread: () => Effect.never,
      });
      const rank = yield* threads.rank("thread").pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(rank)).toBe("owner");
    }),
  );

  type Records = (filter: { readonly runIds?: unknown }) => Effect.Effect<unknown, string>;
  const thread = (bot: boolean, records: Records) =>
    makeMemoryGuardThreads({
      getThreadShell: () =>
        Effect.succeed({
          activeRunId: "run",
          lineage: { parentThreadId: null },
          botConfig: bot ? { projects: [] } : null,
        }),
      getThreadRecords: (_id: unknown, _fields: unknown, filter: never) => records(filter),
      sendToThread: () => Effect.never,
    } as never).rank("thread");
  const startedByAnotherAgent = Effect.succeed({
    runs: [{ id: "run", ordinal: 1, startedAt: DateTime.makeUnsafe(0), userMessageId: "message" }],
    messages: [
      {
        id: "message",
        threadId: "thread",
        runId: "run",
        role: "user",
        createdBy: "agent",
        creationSource: "mcp",
        text: "Build it.",
        createdAt: DateTime.makeUnsafe(0),
      },
    ],
    turnItems: [],
  });

  it.effect.each([
    { bot: true, read: false, rank: "owner" },
    { bot: false, read: false, rank: "unread worker" },
    { bot: true, read: true, rank: "bot" },
    { bot: false, read: true, rank: "worker" },
  ])("ranks a running thread (Bot $bot, origin read $read) as $rank", ({ bot, read, rank }) =>
    Effect.gen(function* () {
      const records = read ? startedByAnotherAgent : Effect.fail("read failed");
      expect(yield* thread(bot, () => records)).toBe(rank);
    }),
  );

  const resumedAfterRestart = Effect.succeed({
    runs: [
      {
        id: "run",
        ordinal: 2,
        startedAt: DateTime.makeUnsafe(0),
        userMessageId: "message:restart-continuation:earlier",
        restartContinuationOfRunId: "earlier",
      },
    ],
    messages: [
      {
        id: "message:restart-continuation:earlier",
        threadId: "thread",
        runId: "run",
        role: "user",
        createdBy: "agent",
        creationSource: "server",
        text: "Continue where you left off.",
        createdAt: DateTime.makeUnsafe(0),
      },
    ],
    turnItems: [],
  });
  const earlierTurn = Effect.succeed({
    runs: [{ id: "earlier", ordinal: 1, userMessageId: "message" }],
    messages: [
      {
        id: "message",
        threadId: "thread",
        runId: "earlier",
        role: "user",
        createdBy: "agent",
        creationSource: "mcp",
        text: "Build it.",
        createdAt: DateTime.makeUnsafe(0),
      },
    ],
    turnItems: [],
  });

  it.effect.each([
    { bot: true, read: false, rank: "owner" },
    { bot: false, read: false, rank: "unread worker" },
    { bot: true, read: true, rank: "bot" },
    { bot: false, read: true, rank: "worker" },
  ])("ranks a resumed turn (Bot $bot, earlier turn read $read) as $rank", ({ bot, read, rank }) =>
    Effect.gen(function* () {
      const earlier = read ? earlierTurn : Effect.fail("read failed");
      expect(
        yield* thread(bot, ({ runIds }) => (runIds === undefined ? resumedAfterRestart : earlier)),
      ).toBe(rank);
    }),
  );
});
