import { noteAnswer } from "@t3tools/client-runtime/nuko/answer-guard";
import * as EnvironmentConnection from "@t3tools/client-runtime/connection";
import { subscribe } from "@t3tools/client-runtime/rpc";
import {
  awaitAtomResult,
  createRuntimeCommand,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { ThreadSnapshotLoader } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_ROUTINE_WS_METHODS } from "@t3tools/contracts/nuko/routines";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentSession } from "../../../state/session";
import { threadEnvironment } from "../../../state/threads";
import { checkPushRequest, type PushRequest, type PushResponse } from "./pushNotificationResponse";

const FIRST_CONNECTION_TIMEOUT = "7 seconds";
const PUSH_READ_TIMEOUT = "7 seconds";
const PUSH_REPLY_TIMEOUT = "6 seconds";

export type PushOutcome =
  | "answered"
  | "chat"
  | "offline"
  | "resolved"
  | "review"
  | "permissions"
  | "reply-unconfirmed"
  | "unknown";

const loadRequest = Effect.fnUntraced(function* (
  prepared: EnvironmentConnection.PreparedConnection,
  target: Extract<PushResponse["target"], { requestId: string }>,
) {
  const loader = yield* ThreadSnapshotLoader;
  const current = yield* loader.load(prepared, target.threadId);
  switch (current._tag) {
    case "present":
      return checkPushRequest(target, current.snapshot.projection);
    case "missing":
      return null;
    case "unavailable":
      return undefined;
  }
});

export const pushResponseCommand = {
  label: "nuko:notification-response",
  execute: Effect.fn("NukoPush.routeResponse")(function* (
    { target, decision }: PushResponse,
    atoms: AtomRegistry.AtomRegistry,
  ): Effect.fn.Return<
    PushOutcome,
    never,
    EnvironmentConnection.EnvironmentRegistry.EnvironmentRegistry | ThreadSnapshotLoader
  > {
    const registry = yield* EnvironmentConnection.EnvironmentRegistry.EnvironmentRegistry;
    const entry = (yield* SubscriptionRef.get(registry.entries)).get(target.environmentId);
    if (
      entry === undefined ||
      (Option.isNone(entry.profile) &&
        !entry.alternateRoutes?.some((route) => Option.isSome(route.profile)))
    ) {
      return "unknown";
    }
    if (target.kind === "chat") return "chat";
    if (!entry.enabled || entry.unsupportedReason !== undefined) return "offline";
    return yield* registry
      .run(
        target.environmentId,
        Effect.gen(function* (): Effect.fn.Return<
          PushOutcome,
          never,
          EnvironmentConnection.EnvironmentSupervisor.EnvironmentSupervisor | ThreadSnapshotLoader
        > {
          const supervisor =
            yield* EnvironmentConnection.EnvironmentSupervisor.EnvironmentSupervisor;
          const firstConnection = yield* Effect.gen(function* () {
            const state = yield* SubscriptionRef.get(supervisor.state);
            if (state.phase === "connected") return Option.some(state);
            yield* registry.retryNow(target.environmentId);
            return yield* SubscriptionRef.changes(supervisor.state).pipe(
              Stream.filter((state) => state.phase === "connected"),
              Stream.runHead,
            );
          }).pipe(Effect.timeoutOption(FIRST_CONNECTION_TIMEOUT), Effect.map(Option.flatten));
          if (Option.isNone(firstConnection)) return "offline";
          const prepared = yield* SubscriptionRef.get(supervisor.prepared);
          if (Option.isNone(prepared)) return "offline";
          if (target.kind === "routine") {
            const first = yield* subscribe(NUKO_ROUTINE_WS_METHODS.routinesSubscribe, {}).pipe(
              Stream.runHead,
              Effect.orElseSucceed(() => Option.none()),
              Effect.timeoutOption(PUSH_READ_TIMEOUT),
              Effect.map(Option.flatten),
            );
            if (Option.isNone(first)) return "offline";
            return first.value.routines.some(
              (routine) =>
                routine.botThreadId === target.botThreadId &&
                routine.task.id === target.routineTaskId &&
                routine.pendingChange !== null,
            )
              ? "review"
              : "resolved";
          }

          const request = yield* loadRequest(prepared.value, target);
          if (request === undefined) return "offline";
          if (request === null) return "resolved";
          if (decision === null || !request.canAnswer) return "review";

          const session = yield* awaitAtomResult(
            atoms,
            environmentSession.sessionStateAtom(target.environmentId),
          ).pipe(
            Effect.orElseSucceed(() => null),
            Effect.timeoutOption(PUSH_READ_TIMEOUT),
          );
          if (Option.isNone(session) || session.value === null) return "offline";
          if (!sessionGrantsScope(session.value, AuthOrchestrationOperateScope))
            return "permissions";
          const current = yield* SubscriptionRef.get(supervisor.state);
          if (
            AppState.currentState !== "active" ||
            current.phase !== "connected" ||
            current.generation !== firstConnection.value.generation
          ) {
            return "offline";
          }

          let sent: (went: boolean) => void = () => {};
          noteAnswer(target.requestId, new Promise((resolve) => (sent = resolve)));
          const answer = yield* threadEnvironment.respondToApproval
            .run(atoms, {
              environmentId: target.environmentId,
              input: { threadId: target.threadId, requestId: target.requestId, decision },
            })
            .pipe(
              Effect.timeoutOption(PUSH_REPLY_TIMEOUT),
              Effect.raceFirst(
                SubscriptionRef.changes(supervisor.state).pipe(
                  Stream.filter(
                    (state) =>
                      state.phase !== "connected" || state.generation !== current.generation,
                  ),
                  Stream.runHead,
                  Effect.as(Option.none()),
                ),
              ),
              Effect.exit,
            );
          sent(Exit.isSuccess(answer) && Option.isSome(answer.value));
          if (Exit.isSuccess(answer) && Option.isSome(answer.value)) return "answered";
          // A request can resolve on another device between the read and the send.
          const after = yield* SubscriptionRef.get(supervisor.state);
          if (after.phase === "connected" && after.generation === current.generation) {
            const checked = yield* loadRequest(prepared.value, target);
            if (checked === null) return "resolved";
          }
          return "reply-unconfirmed";
        }),
      )
      .pipe(Effect.orElseSucceed(() => "offline" as const));
  }),
};

const lookupPush = createRuntimeCommand(connectionAtomRuntime, pushResponseCommand);

const lookupApproval = createRuntimeCommand(connectionAtomRuntime, {
  label: "nuko:approval-check",
  execute: Effect.fn("NukoPush.checkApproval")(function* (target: PushRequest) {
    const registry = yield* EnvironmentConnection.EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry
      .run(
        target.environmentId,
        Effect.gen(function* () {
          const supervisor =
            yield* EnvironmentConnection.EnvironmentSupervisor.EnvironmentSupervisor;
          const prepared = yield* SubscriptionRef.get(supervisor.prepared);
          return Option.isNone(prepared) ? undefined : yield* loadRequest(prepared.value, target);
        }),
      )
      .pipe(Effect.timeout(PUSH_READ_TIMEOUT));
  }),
});

export async function checkApproval(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): Promise<"open" | "answered" | "unknown"> {
  const result = await runAtomCommand(
    appAtomRegistry,
    lookupApproval,
    { kind: "approval", environmentId, threadId, botThreadId: threadId, requestId },
    { reportFailure: false },
  );
  if (result._tag !== "Success" || result.value === undefined) return "unknown";
  return result.value === null ? "answered" : "open";
}

export async function resolvePushResponse(
  response: PushResponse,
  signal: AbortSignal,
): Promise<PushOutcome> {
  const result = await runAtomCommand(appAtomRegistry, lookupPush, response, {
    signal,
    reportFailure: false,
    reportDefect: false,
  });
  return result._tag === "Success" ? result.value : "offline";
}
