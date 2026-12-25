import { assert, it } from "@effect/vitest";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { nukoQueuedStartSessions } from "./queuedStartSessions.ts";

const session = (id: string, cwd: string, shared: boolean) =>
  ({
    id: ProviderSessionId.make(id),
    status: "ready",
    cwd,
    capabilities: {
      sessions: { supportsMultipleProviderThreadsPerSession: shared },
    },
  }) as never;

const run = (ordinal: number, cwd?: string) => ({
  ordinal,
  status: cwd === undefined ? ("queued" as const) : ("completed" as const),
  startedAt: cwd === undefined ? null : DateTime.makeUnsafe(ordinal * 1000),
  completedAt: cwd === undefined ? null : DateTime.makeUnsafe(ordinal * 1000 + 500),
  ...(cwd === undefined ? {} : { nukoExecutionCwd: cwd }),
});

const start = (input: {
  readonly sessions: ReadonlyArray<ReturnType<typeof session>>;
  readonly runs?: ReadonlyArray<ReturnType<typeof run>>;
  readonly storedCwd?: string;
  readonly executionCwd: string;
}) =>
  nukoQueuedStartSessions({
    thread: { worktreePath: null },
    storedCheckpointScope: input.storedCwd === undefined ? undefined : { cwd: input.storedCwd },
    runs: input.runs ?? [],
    providerSessions: input.sessions as never,
    resolveCwd: Effect.succeed(input.executionCwd),
    mapError: () => "map-error" as const,
  });

it.effect("does not treat a shared session in another thread's folder as a workspace move", () =>
  Effect.gen(function* () {
    const result = yield* start({
      sessions: [session("session:shared", "/folder-a", true)],
      runs: [run(1, "/folder-b"), run(2)],
      storedCwd: "/folder-b",
      executionCwd: "/folder-b",
    });
    assert.deepEqual(result.staleSessions(), []);
    assert.equal(
      result.reuseProviderSessionId(ProviderSessionId.make("session:shared")),
      "session:shared",
    );
  }),
);

it.effect("finds a moved workspace from the workspace of the thread's last executed run", () =>
  Effect.gen(function* () {
    const result = yield* start({
      sessions: [session("session:old", "/old-home", true)],
      runs: [run(1, "/old-home"), run(2)],
      storedCwd: "/old-home",
      executionCwd: "/new-home",
    });
    assert.deepEqual(
      result.staleSessions().map((candidate) => candidate.id),
      ["session:old"],
    );
    assert.isNull(result.reuseProviderSessionId(ProviderSessionId.make("session:old")));
    assert.equal(
      result.detachReason(ProviderSessionId.make("session:old"), "fallback"),
      "Workspace changed.",
    );
  }),
);

it.effect("compares against the workspace the latest started run ran in", () =>
  Effect.gen(function* () {
    const result = yield* start({
      sessions: [session("session:new", "/new-home", true)],
      runs: [run(1, "/old-home"), run(2, "/new-home"), run(3)],
      storedCwd: "/scratch",
      executionCwd: "/new-home",
    });
    assert.deepEqual(result.staleSessions(), []);
  }),
);

it.effect("keeps the session cwd comparison for a session only one thread can use", () =>
  Effect.gen(function* () {
    const result = yield* start({
      sessions: [session("session:exclusive", "/old-home", false)],
      executionCwd: "/new-home",
    });
    assert.deepEqual(
      result.staleSessions().map((candidate) => candidate.id),
      ["session:exclusive"],
    );
  }),
);

it.effect("replaces a shared session in the destination folder when the thread moves into it", () =>
  Effect.gen(function* () {
    const result = yield* start({
      sessions: [session("session:shared-a", "/folder-a", true)],
      runs: [run(1, "/folder-b"), run(2)],
      storedCwd: "/folder-b",
      executionCwd: "/folder-a",
    });
    assert.deepEqual(
      result.staleSessions().map((candidate) => candidate.id),
      ["session:shared-a"],
    );
    assert.isNull(result.reuseProviderSessionId(ProviderSessionId.make("session:shared-a")));
  }),
);
