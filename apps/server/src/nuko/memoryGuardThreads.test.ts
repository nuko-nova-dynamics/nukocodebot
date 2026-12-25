import * as SlowClock from "../../testkit/slowClock.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { mostProtected } from "./memoryGuard.ts";
import { makeMemoryGuardThreads } from "./memoryGuardThreads.ts";

const FROM_AGENT = { createdBy: "agent", creationSource: "mcp" };
const FROM_OWNER = { createdBy: "user", creationSource: "web" };
const RESUMED = [
  { id: "running", continues: { usageLimitContinuationOfRunId: "limited" }, from: FROM_AGENT },
  { id: "limited", continues: { manualContinuationOfRunId: "failed" }, from: FROM_AGENT },
  { id: "failed", continues: { restartContinuationOfRunId: "first" }, from: FROM_AGENT },
  { id: "first", continues: {}, from: FROM_AGENT },
];

const BREAKS = {
  fails: () => Effect.fail("read failed"),
  crashes: () => Effect.die("read crashed"),
  "takes too long": () => Effect.never,
  "finds nothing": (nothing: unknown) => Effect.succeed(nothing),
};

const rankOf = Effect.fnUntraced(function* (input: {
  readonly bot: boolean;
  readonly runs?: typeof RESUMED;
  readonly activeRunId?: string | null;
  readonly broken?: { readonly lookup: number; readonly how: keyof typeof BREAKS };
  readonly allBroken?: keyof typeof BREAKS;
}) {
  let lookups = 0;
  const lookup = (found: unknown, nothing: unknown) =>
    Effect.suspend((): Effect.Effect<unknown, string> => {
      lookups += 1;
      const how = input.allBroken ?? (input.broken?.lookup === lookups && input.broken.how);
      return how ? BREAKS[how](nothing) : Effect.succeed(found);
    });
  const threads = makeMemoryGuardThreads({
    getThreadShell: () =>
      lookup(
        {
          activeRunId: input.activeRunId === undefined ? "running" : input.activeRunId,
          lineage: { parentThreadId: null },
          botConfig: input.bot ? { projects: [] } : null,
        },
        null,
      ),
    getThreadRecords: (_: unknown, __: unknown, { runIds }: { runIds: ReadonlyArray<string> }) => {
      const runs = (input.runs ?? RESUMED).filter(({ id }) => runIds.includes(id));
      return lookup(
        {
          runs: runs.map(({ id, continues }) => ({ id, userMessageId: `to ${id}`, ...continues })),
          messages: runs.map(({ id, from }) => ({ id: `to ${id}`, runId: id, ...from })),
        },
        { runs: [], messages: [] },
      );
    },
    sendToThread: () => Effect.never,
  } as never);
  const ranking = yield* threads.rank("thread").pipe(Effect.forkChild({ startImmediately: true }));
  yield* SlowClock.adjust("2 seconds");
  return { rank: yield* Fiber.join(ranking), lookups };
});

describe("memory guard threads", () => {
  it.effect("ranks an agent below the owner's only when every lookup says so", () =>
    Effect.gen(function* () {
      expect((yield* rankOf({ bot: true })).rank).toBe("bot");
      const { rank, lookups } = yield* rankOf({ bot: false });
      expect(rank).toBe("worker");
      expect(lookups).toBeGreaterThan(RESUMED.length);
      for (const how of Object.keys(BREAKS) as Array<keyof typeof BREAKS>) {
        for (let lookup = 1; lookup <= lookups; lookup += 1) {
          const broken = { lookup, how };
          const label = `lookup ${lookup} ${how}`;
          expect((yield* rankOf({ bot: true, broken })).rank, label).toBe("owner");
          expect((yield* rankOf({ bot: false, broken })).rank, label).toMatch(/^(unread|owner)/);
        }
        expect((yield* rankOf({ bot: true, allBroken: how })).rank, how).toBe("owner");
      }
    }),
  );

  it.effect("finds the owner's message anywhere in a resumed turn", () =>
    Effect.gen(function* () {
      for (const { id } of RESUMED) {
        const runs = RESUMED.map((run) => (run.id === id ? { ...run, from: FROM_OWNER } : run));
        expect((yield* rankOf({ bot: true, runs })).rank, id).toBe("owner");
      }
    }),
  );

  it.effect("does not protect an agent at rest, or one that only reports stopped work", () =>
    Effect.gen(function* () {
      expect((yield* rankOf({ bot: true, activeRunId: null })).rank).toBe("bot");
      const continues = { restartContinuationOfRunId: "first", restartBackgroundWorkOnly: true };
      const runs = [
        { id: "running", continues, from: FROM_AGENT },
        { id: "first", continues: {}, from: FROM_OWNER },
      ] as never;
      expect((yield* rankOf({ bot: true, runs })).rank).toBe("bot");
    }),
  );

  it("protects an agent whose threads are gone", () => {
    expect(mostProtected([])).toBe(mostProtected(["owner"]));
  });
});
