import { describe, expect, it } from "@effect/vitest";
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
});
