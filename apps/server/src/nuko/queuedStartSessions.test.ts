import { assert, it } from "@effect/vitest";
import { CheckpointScopeId, ProviderSessionId, ProviderThreadId, RunId } from "@t3tools/contracts";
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

const scope = (id: string, providerThreadId: ProviderThreadId, runId: RunId, cwd: string) => ({
  id: CheckpointScopeId.make(id),
  providerThreadId,
  runId,
  kind: "root_run" as const,
  cwd,
  createdAt: DateTime.makeUnsafe(0),
});

const start = (input: {
  readonly sessions: ReadonlyArray<ReturnType<typeof session>>;
  readonly scopes?: ReadonlyArray<ReturnType<typeof scope>>;
  readonly storedCwd?: string;
  readonly executionCwd: string;
  readonly providerThreadId?: ProviderThreadId;
  readonly queuedRunId?: RunId;
}) =>
  nukoQueuedStartSessions({
    thread: { worktreePath: null },
    storedCheckpointScope: input.storedCwd === undefined ? undefined : { cwd: input.storedCwd },
    providerThreadId: input.providerThreadId ?? ProviderThreadId.make("provider-thread:b"),
    queuedRunId: input.queuedRunId ?? RunId.make("run:queued"),
    checkpointScopes: input.scopes ?? [],
    providerSessions: input.sessions as never,
    resolveCwd: Effect.succeed(input.executionCwd),
    mapError: () => "map-error" as const,
  });

it.effect("does not treat a shared session in another thread's folder as a workspace move", () =>
  Effect.gen(function* () {
    const providerThreadId = ProviderThreadId.make("provider-thread:b");
    const queuedRunId = RunId.make("run:b:queued");
    const result = yield* start({
      sessions: [session("session:shared", "/folder-a", true)],
      scopes: [scope("scope:b", providerThreadId, RunId.make("run:b:first"), "/folder-b")],
      storedCwd: "/folder-b",
      executionCwd: "/folder-b",
      providerThreadId,
      queuedRunId,
    });
    assert.deepEqual(result.staleSessions(), []);
    assert.equal(
      result.reuseProviderSessionId(ProviderSessionId.make("session:shared")),
      "session:shared",
    );
  }),
);

it.effect("finds a moved workspace from the thread's recorded checkpoint workspace", () =>
  Effect.gen(function* () {
    const providerThreadId = ProviderThreadId.make("provider-thread:moved");
    const queuedRunId = RunId.make("run:moved:queued");
    const result = yield* start({
      sessions: [session("session:old", "/old-home", true)],
      scopes: [scope("scope:moved", providerThreadId, RunId.make("run:moved:first"), "/old-home")],
      storedCwd: "/old-home",
      executionCwd: "/new-home",
      providerThreadId,
      queuedRunId,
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

it.effect("keeps the session cwd comparison for a session only one thread can use", () =>
  Effect.gen(function* () {
    const result = yield* start({
      sessions: [session("session:exclusive", "/old-home", false)],
      executionCwd: "/new-home",
      providerThreadId: ProviderThreadId.make("provider-thread:exclusive"),
      queuedRunId: RunId.make("run:exclusive:queued"),
    });
    assert.deepEqual(
      result.staleSessions().map((candidate) => candidate.id),
      ["session:exclusive"],
    );
  }),
);

it.effect("replaces a shared session in the destination folder when the thread moves into it", () =>
  Effect.gen(function* () {
    const providerThreadId = ProviderThreadId.make("provider-thread:b-to-a");
    const result = yield* start({
      sessions: [session("session:shared-a", "/folder-a", true)],
      scopes: [
        scope("scope:b-to-a", providerThreadId, RunId.make("run:b-to-a:first"), "/folder-b"),
      ],
      storedCwd: "/folder-b",
      executionCwd: "/folder-a",
      providerThreadId,
      queuedRunId: RunId.make("run:b-to-a:queued"),
    });
    assert.deepEqual(
      result.staleSessions().map((candidate) => candidate.id),
      ["session:shared-a"],
    );
    assert.isNull(result.reuseProviderSessionId(ProviderSessionId.make("session:shared-a")));
  }),
);
