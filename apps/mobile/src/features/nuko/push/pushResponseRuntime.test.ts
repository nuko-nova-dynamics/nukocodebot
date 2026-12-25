import { expect, it } from "@effect/vitest";
import * as Connection from "@t3tools/client-runtime/connection";
import { ThreadSnapshotLoader } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import { pushResponseCommand } from "./pushResponseRuntime";

const answer = vi.hoisted(() => vi.fn());

vi.mock("../../../connection/runtime", () => ({ connectionAtomRuntime: null }));
vi.mock("../../../state/atom-registry", () => ({ appAtomRegistry: null }));
vi.mock("../../../state/session", () => ({
  environmentSession: { sessionStateAtom: vi.fn() },
}));
vi.mock("../../../state/threads", () => ({
  threadEnvironment: { respondToApproval: { run: answer } },
}));
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("./pushNotificationResponse", () => ({
  checkPushRequest: () => ({ canAnswer: true }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  awaitAtomResult: () =>
    Effect.succeed({ authenticated: true, permissions: [AuthOrchestrationOperateScope] }),
  createRuntimeCommand: vi.fn(),
}));

it.effect("answers the exact pending request after retrying a paired server in backoff", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("paired");
    const threadId = ThreadId.make("thread");
    const requestId = RuntimeRequestId.make("request");
    const connected: Connection.SupervisorConnectionState = {
      ...Connection.AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      generation: 2,
    };
    const state = yield* SubscriptionRef.make<Connection.SupervisorConnectionState>({
      ...connected,
      phase: "backoff",
    });
    const endpoint = {} as Connection.PreparedConnection;
    const prepared = yield* SubscriptionRef.make(Option.some(endpoint));
    const entries = yield* SubscriptionRef.make(
      new Map([[environmentId, { profile: Option.some({}), enabled: true }]]),
    );
    const retryStarted = yield* Deferred.make<void>();
    const retryNow = vi.fn(() => Deferred.succeed(retryStarted, undefined).pipe(Effect.asVoid));
    const supervisor = {
      state,
      prepared,
    } as Connection.EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    const registry = {
      entries,
      retryNow,
      run: (
        _id: EnvironmentId,
        task: Effect.Effect<unknown, never, Connection.EnvironmentSupervisor.EnvironmentSupervisor>,
      ) =>
        Effect.provideService(
          task,
          Connection.EnvironmentSupervisor.EnvironmentSupervisor,
          supervisor,
        ),
    } as unknown as Connection.EnvironmentRegistry.EnvironmentRegistry["Service"];
    const load = vi.fn(() =>
      Effect.succeed({ _tag: "present", snapshot: {} } as Effect.Success<
        ReturnType<ThreadSnapshotLoader["Service"]["load"]>
      >),
    );
    answer.mockReturnValue(Effect.void);
    const atoms = AtomRegistry.make();
    const response = yield* pushResponseCommand
      .execute(
        {
          target: { kind: "approval", environmentId, botThreadId: threadId, threadId, requestId },
          decision: "accept",
        },
        atoms,
      )
      .pipe(
        Effect.provideService(Connection.EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ThreadSnapshotLoader, { load }),
        Effect.forkChild,
      );

    const triedBeforeAnswer = yield* Effect.raceFirst(
      Deferred.await(retryStarted).pipe(Effect.as(true)),
      Fiber.await(response).pipe(Effect.as(false)),
    );
    expect(triedBeforeAnswer).toBe(true);
    yield* SubscriptionRef.set<Connection.SupervisorConnectionState>(state, {
      ...connected,
      phase: "connecting",
    });
    yield* SubscriptionRef.set(state, connected);
    expect(yield* Fiber.join(response)).toBe("answered");
    expect(retryNow).toHaveBeenCalledExactlyOnceWith(environmentId);
    expect(load).toHaveBeenCalledExactlyOnceWith(endpoint, threadId);
    expect(answer).toHaveBeenCalledExactlyOnceWith(atoms, {
      environmentId,
      input: { threadId, requestId, decision: "accept" },
    });
  }),
);
