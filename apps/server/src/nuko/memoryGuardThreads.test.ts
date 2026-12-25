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

  const thread = (bot: boolean, records: Effect.Effect<unknown, string>) =>
    makeMemoryGuardThreads({
      getThreadShell: () =>
        Effect.succeed({
          activeRunId: "run",
          lineage: { parentThreadId: null },
          botConfig: bot ? { projects: [] } : null,
        }),
      getThreadRecords: () => records,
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
      expect(yield* thread(bot, records)).toBe(rank);
    }),
  );
});
