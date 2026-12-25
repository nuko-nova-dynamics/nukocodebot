import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import {
  nukoApprovalIsForPerson,
  nukoApprovalSurfacesAt,
  nukoBotMessageKind,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  type NukoNotifyBotConfig,
  type NukoNotifyKind,
  nukoNotifyDecision,
} from "@t3tools/contracts/nuko/notifications";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { RoutineEvents } from "../routines/RoutineEvents.ts";
import { listRoutineOwners } from "../routines/routineStore.ts";

type Threads = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "getThreadShell" | "getThreadRecords"
>;

interface RelayBotConfig extends NukoNotifyBotConfig {
  readonly messagedAt?: string | undefined;
  readonly standbyOf?: unknown;
  readonly approvalQuestions?:
    | ReadonlyArray<{ readonly threadId: string; readonly requestId: string }>
    | undefined;
}

interface RelayThread extends NukoBotCandidate<RelayBotConfig> {
  readonly id: ThreadId;
  readonly latestRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunRequestedAt?: DateTime.Utc | null | undefined;
  readonly latestRunCompletedAt?: DateTime.Utc | null | undefined;
  readonly pendingRuntimeRequest?: {
    readonly id: string;
    readonly kind: string;
    readonly createdAt: DateTime.Utc;
  } | null;
}

/** What a published phase is, for a Bot or for one of its workers; null when no setting governs it. */
function nukoRelayRequestKind(phase: string): NukoNotifyKind | null {
  if (phase === "waiting_for_approval") return "approval";
  if (phase === "waiting_for_input") return "question";
  return null;
}

const nukoBotCompletionDecision = (config: NukoNotifyBotConfig, now: number) =>
  nukoNotifyDecision({
    settings: config.notifications,
    kind: nukoBotMessageKind(config),
    now,
    listOnly: nukoBotMessageListOnly(config),
    urgent: nukoBotMessageUrgent(config),
  });

const nukoBotRunMessaged = (
  thread: Pick<RelayThread, "latestRunStartedAt" | "latestRunRequestedAt" | "latestRunCompletedAt">,
  config: RelayBotConfig,
): boolean => {
  if (config.messagedAt === undefined) return false;
  const at = Date.parse(config.messagedAt);
  if (!Number.isFinite(at)) return false;
  const startedAt = thread.latestRunStartedAt ?? thread.latestRunRequestedAt;
  if (startedAt == null || at < DateTime.toEpochMillis(startedAt)) return false;
  const completedAt = thread.latestRunCompletedAt;
  return completedAt == null || at <= DateTime.toEpochMillis(completedAt);
};

// A shell that cannot be read, for any reason, leaves the relay's snapshot as it was.
export const readNukoRelayShell = (threads: Threads, threadId: ThreadId) =>
  threads.getThreadShell(threadId).pipe(Effect.catchCause(() => Effect.succeed(null)));

/** Replaying a held completion must respect current settings, without rescheduling other cards. */
export function nukoAllowsSettledCompletion(source: RelayThread, now: number): boolean {
  if (nukoIsBot(source, true) && source.botConfig.standbyOf !== undefined) return false;
  return (
    !nukoIsBot(source) ||
    (nukoBotRunMessaged(source, source.botConfig) &&
      nukoBotCompletionDecision(source.botConfig, now) === "notify")
  );
}

/** Whether an approval asks for a person (an app, or Nuko itself), as the Bot's rules read it. */
const forPerson = (threads: Threads, threadId: ThreadId, request: { id: string; kind: string }) =>
  nukoApprovalIsForPerson(request.kind)
    ? Effect.succeed(true)
    : threads
        .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["approval_request"] })
        .pipe(
          Effect.map(({ turnItems }) =>
            turnItems.some(
              (item) =>
                item.type === "approval_request" &&
                item.requestId === request.id &&
                nukoApprovalIsForPerson(request.kind, item),
            ),
          ),
          Effect.catchCause(() => Effect.succeed(false)),
        );

/** The newest routine change of a Bot's that waits for the owner, if any. */
const pendingRoutine = Effect.fnUntraced(function* (botId: ThreadId) {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sql)) return null;
  const owners = yield* listRoutineOwners(sql.value).pipe(
    Effect.catchCause(() => Effect.succeed([])),
  );
  const waiting = owners.flatMap((owner) =>
    owner.botThreadId === botId && owner.pendingChange !== null ? [owner.pendingChange] : [],
  );
  return (
    waiting.toSorted((left, right) => right.requestedAt.localeCompare(left.requestedAt))[0] ?? null
  );
});

// Republishes already asked for, so each approval is republished once when it becomes the owner's.
const republishing = new Set<string>();
let watchingRoutines = false;

/** Republishes a Bot when a routine change of its starts or stops waiting, so its card follows. */
const watchRoutines = Effect.fnUntraced(function* (
  republish: (threadId: ThreadId) => Effect.Effect<void>,
) {
  if (watchingRoutines) return;
  watchingRoutines = true;
  const events = yield* Effect.serviceOption(RoutineEvents);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(events) || Option.isNone(sql)) return;
  let waitingBots = new Set<ThreadId>();
  yield* Stream.fromPubSub(events.value.changed).pipe(
    Stream.runForEach(() =>
      listRoutineOwners(sql.value).pipe(
        Effect.catchCause(() => Effect.succeed([])),
        Effect.flatMap((owners) => {
          const now = new Set(
            owners.flatMap((owner) => (owner.pendingChange === null ? [] : [owner.botThreadId])),
          );
          const changed = [...new Set([...waitingBots, ...now])];
          waitingBots = now;
          return Effect.forEach(changed, republish, { discard: true });
        }),
      ),
    ),
    Effect.forkDetach,
  );
});

/**
 * The relay's snapshot after the Bot's settings. What they keep from notifying publishes as no
 * state: the hosted relay alerts on every new phase. A worker's approval waits until it surfaces;
 * `republish` publishes a thread again when that changes.
 */
export const nukoRelaySnapshot = Effect.fnUntraced(function* <
  S extends {
    readonly state: { readonly phase: string } | null;
    readonly subagentWait: unknown;
  },
>(
  threads: Threads,
  thread: Option.Option<RelayThread>,
  snapshot: S,
  republish: (threadId: ThreadId) => Effect.Effect<void>,
  scoped?: { readonly shell: OrchestrationV2ThreadShell | null },
) {
  if (Option.isNone(thread)) return snapshot;
  yield* watchRoutines(republish);
  const hidden = { ...snapshot, state: null, subagentWait: null };
  const shell =
    scoped === undefined ? yield* readNukoRelayShell(threads, thread.value.id) : scoped.shell;
  // The awareness snapshot carries no Bot config, so the shell is read for it.
  const source = shell ?? thread.value;
  // A standby's stand-in is hidden from the lists, and raises nothing either.
  if (nukoIsBot(source, true) && source.botConfig.standbyOf !== undefined) return hidden;
  const ownConfig = nukoIsBot(source) ? source.botConfig : undefined;
  const now = yield* Clock.currentTimeMillis;
  if (ownConfig != null) {
    // A Bot that asked the owner about a worker's approval: that worker's card can show now.
    for (const question of ownConfig.approvalQuestions ?? []) {
      if ("environmentId" in question && question.environmentId !== undefined) continue;
      const key = `asked:${question.threadId}:${question.requestId}`;
      if (republishing.has(key)) continue;
      republishing.add(key);
      yield* republish(question.threadId as ThreadId);
    }
    const phase = snapshot.state?.phase;
    if (shell !== null && phase !== "waiting_for_approval" && phase !== "waiting_for_input") {
      const routine = yield* pendingRoutine(thread.value.id);
      if (
        routine !== null &&
        nukoNotifyDecision({ settings: ownConfig.notifications, kind: "routine", now }) === "notify"
      ) {
        const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
        if (Option.isSome(environment)) {
          const environmentId = yield* environment.value.getEnvironmentId;
          const card = {
            environmentId,
            threadId: thread.value.id,
            projectTitle: shell.title,
            threadTitle: routine.title,
            phase: "waiting_for_approval",
            headline: "Routine waits for your OK",
            modelTitle: shell.modelSelection.model,
            updatedAt: routine.requestedAt,
            deepLink: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(thread.value.id)}`,
          };
          return { ...snapshot, state: card, subagentWait: null } as S;
        }
      }
    }
  }
  if (snapshot.state === null) return snapshot;
  const phase = snapshot.state.phase;
  let botConfig = ownConfig;
  let surfacesAt: number | undefined;
  if (ownConfig == null) {
    // A worker's failed run follows upstream's mute switch; a finished one is its Bot's to report.
    if (phase !== "waiting_for_approval" && phase !== "waiting_for_input" && phase !== "completed")
      return snapshot;
    const botId = shell?.groupedUnderThreadId;
    if (botId == null) return snapshot;
    const bot = yield* readNukoRelayShell(threads, botId);
    // With its Bot gone, the worker's request or result takes the ordinary path.
    if (!nukoIsBot(bot) || bot.archivedAt != null) return snapshot;
    if (phase === "completed") return hidden;
    botConfig = bot.botConfig;
    const request = thread.value.pendingRuntimeRequest;
    if (botConfig != null && phase === "waiting_for_approval" && request != null) {
      const asked = (botConfig.approvalQuestions ?? []).some(
        (question) => question.threadId === thread.value.id && question.requestId === request.id,
      );
      surfacesAt = nukoApprovalSurfacesAt({
        asked,
        forPerson: asked ? false : yield* forPerson(threads, thread.value.id, request),
        createdAt: DateTime.toEpochMillis(request.createdAt),
      });
    }
  }
  if (botConfig == null) return snapshot;
  const kind = nukoRelayRequestKind(phase);
  const level =
    phase === "completed" && ownConfig != null
      ? nukoBotRunMessaged(source, ownConfig)
        ? nukoBotCompletionDecision(ownConfig, now)
        : "off"
      : kind === null
        ? null
        : nukoNotifyDecision({
            settings: botConfig.notifications,
            kind,
            now,
            ...(surfacesAt === undefined ? {} : { surfacesAt }),
          });
  if (level === null || level === "notify") return snapshot;
  const request = thread.value.pendingRuntimeRequest;
  if (surfacesAt !== undefined && now < surfacesAt && Number.isFinite(surfacesAt) && request) {
    const key = `due:${thread.value.id}:${request.id}`;
    if (!republishing.has(key)) {
      republishing.add(key);
      yield* Effect.sleep(surfacesAt - now).pipe(
        Effect.andThen(republish(thread.value.id)),
        Effect.forkDetach,
      );
    }
  }
  return hidden;
});
