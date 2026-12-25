import {
  type EnvironmentId,
  RuntimeRequestId,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { botAvatarLook, type BotAvatarChoice, type ThreadBotConfig } from "@t3tools/contracts/bots";
import { nukoIsBot, nukoBotMessagePreview } from "@t3tools/contracts/nuko";
import {
  nukoApprovalIsForPerson,
  nukoApprovalOffers,
  nukoAlertInterruption,
  nukoApprovalSurfacesAt,
  type NukoBotMessagePriority,
  nukoBotMessageKind,
  nukoBotMessageListOnly,
  nukoBotMessageUrgent,
  nukoBreaksQuietHours,
  nukoCardCameWithMessage,
  nukoInQuietHours,
  type NukoInterruptionLevel,
  type NukoNotifyKind,
  nukoNotifyDecision,
  type NukoQuietHours,
} from "@t3tools/contracts/nuko/notifications";
import type { NukoOpenWorkOutcome } from "@t3tools/contracts/nuko/openWork";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { nukoIsPluginUserInput } from "../pluginUserInput.ts";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { NukoBotChat } from "../botChat/BotChatService.ts";
import { holdsSecretValue, quotesHoldSecretValue } from "../memory/secrets.ts";
import { shouldSuppressForDesktopActive } from "./desktopPresence.ts";
import { RoutineEvents } from "../routines/RoutineEvents.ts";
import {
  findRoutineOwner,
  isRoutineRunThread,
  listRoutineOwners,
} from "../routines/routineStore.ts";

const PUSH_LIFETIME_MS = 5 * 60_000;
const RECENT_ITEMS_LIMIT = 4_096;
const GRACE_TIMERS_LIMIT = 1_024;

const OPEN_WORK_ENDED: Record<NukoOpenWorkOutcome, string> = {
  completed: "finished",
  failed: "failed",
  interrupted: "was interrupted",
  cancelled: "was cancelled",
  unreadable: "can't be read",
};

interface NukoPushRouting {
  readonly nukoPush: 1;
  readonly environmentId: EnvironmentId;
  readonly botThreadId?: ThreadId;
  readonly threadId?: ThreadId;
  readonly requestId?: RuntimeRequestId;
  readonly routineTaskId?: ScheduledTaskId;
  readonly kind?: NukoNotifyKind;
  readonly canApprove?: true;
  readonly deliveryId?: string;
}

/**
 * The Bot an alert is from. The iPhone's notification service extension draws its avatar from the
 * app's bundled shapes and shows the alert as a message from it, falling back to the app icon.
 */
interface NukoPushSender {
  readonly threadId: ThreadId;
  readonly name: string;
  readonly avatar: BotAvatarChoice;
}

export type NukoPushEventDelivery = {
  readonly expiration: number;
  readonly collapseId?: string;
} & (
  | {
      readonly kind: "alert";
      readonly payload: {
        readonly aps: {
          readonly alert: {
            readonly title: string;
            readonly subtitle?: string;
            readonly body: string;
          };
          readonly sound: "default";
          readonly "interruption-level": NukoInterruptionLevel;
          readonly "relevance-score": number;
          readonly "mutable-content": 1;
          readonly "thread-id": ThreadId;
          readonly category?: "NUKO_APPROVAL";
        };
        readonly body: NukoPushRouting & { readonly sender: NukoPushSender };
      };
    }
  | {
      readonly kind: "background";
      readonly payload: {
        readonly aps: { readonly "content-available": 1 };
        readonly body: Pick<NukoPushRouting, "nukoPush" | "environmentId">;
      };
    }
);

export interface NukoPushEventItem {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly read: Effect.Effect<NukoPushEventDelivery | null>;
}

type Candidate =
  | { readonly type: "message"; readonly threadId: ThreadId; readonly at: string }
  | {
      readonly type: "request";
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly askedAt?: string;
    }
  | { readonly type: "card"; readonly threadId: ThreadId; readonly requestId: RuntimeRequestId }
  | {
      readonly type: "linkedApproval";
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly at: string;
    }
  | {
      readonly type: "routine";
      readonly threadId: ThreadId;
      readonly taskId: ScheduledTaskId;
      readonly at: string;
    }
  // nuko: a question card a Bot posted in its chat.
  | {
      readonly type: "question";
      readonly threadId: ThreadId;
      readonly questionId: string;
      readonly at: string;
    }
  // nuko: a Bot's work that went on the owner's list unreported; it travels as a list-only `message`.
  | {
      readonly type: "openWork";
      readonly threadId: ThreadId;
      readonly itemId: string;
      readonly at: string;
    };

type Bot = OrchestrationV2ThreadShell & { readonly botConfig: ThreadBotConfig };

export interface NukoPushCurrentItem {
  readonly bot: Bot;
  readonly kind: NukoNotifyKind;
  /** What the phone opens, when not `kind`'s screen: a question card opens the Bot's chat. */
  readonly routeKind?: NukoNotifyKind;
  readonly threadId: ThreadId;
  readonly requestId?: RuntimeRequestId;
  readonly routineTaskId?: ScheduledTaskId;
  readonly canApprove?: true;
  readonly surfacesAt?: number;
  /** A Bot's message that goes on the list without an alert (`nukoBotMessageListOnly`). */
  readonly listOnly?: true;
  /** Why a Bot's message matters now (`NukoBotMessagePriority`). */
  readonly priority?: NukoBotMessagePriority;
  /** What the item says: the start of the message, the question, or what needs approval. */
  readonly text?: string | null | undefined;
}
type CurrentItem = NukoPushCurrentItem;

const candidateId = (candidate: Candidate) =>
  JSON.stringify([
    candidate.type,
    candidate.threadId,
    "requestId" in candidate ? candidate.requestId : candidate.at,
    ...(candidate.type === "routine" ? [candidate.taskId] : []),
    ...(candidate.type === "openWork" ? [candidate.itemId] : []),
    ...(candidate.type === "question" ? [candidate.questionId] : []),
  ]);

const isRecent = (at: number, startedAt: number, now: number) =>
  startedAt <= at && at <= now && now - at < PUSH_LIFETIME_MS;

const isLiveThread = (
  thread: OrchestrationV2ThreadShell | null,
): thread is OrchestrationV2ThreadShell =>
  thread !== null && thread.archivedAt === null && thread.deletedAt === null;

const isActiveBot = (thread: OrchestrationV2ThreadShell | null): thread is Bot =>
  isLiveThread(thread) && nukoIsBot(thread);

const isUserRequest = (kind: OrchestrationV2RuntimeRequest["kind"]) =>
  kind !== "auth_refresh" && kind !== "dynamic_tool_call";

const isUserCard = (item: OrchestrationV2TurnItem) =>
  (item.type === "secret_request" && item.secretStatus === "pending") ||
  (item.type === "link_request" && item.linkStatus === "pending");

function eventCandidates(
  event: OrchestrationV2DomainEvent,
  startedAt: number,
  now: number,
): ReadonlyArray<Candidate> {
  switch (event.type) {
    case "runtime-request.updated":
      return event.payload.status === "pending" &&
        isUserRequest(event.payload.kind) &&
        isRecent(DateTime.toEpochMillis(event.payload.createdAt), startedAt, now)
        ? [{ type: "request", threadId: event.threadId, requestId: event.payload.id }]
        : [];
    case "turn-item.updated":
      if (event.payload.status !== "waiting") return [];
      if (event.payload.type === "approval_request" || event.payload.type === "user_input_request")
        return [{ type: "request", threadId: event.threadId, requestId: event.payload.requestId }];
      return isUserCard(event.payload)
        ? [
            {
              type: "card",
              threadId: event.threadId,
              requestId: RuntimeRequestId.make(event.payload.id),
            },
          ]
        : [];
    case "thread.metadata-updated": {
      const config = event.payload.botConfig;
      if (config == null || config.standbyOf !== undefined) return [];
      const candidates: Candidate[] = [];
      if (
        config.messagedAt !== undefined &&
        isRecent(Date.parse(config.messagedAt), startedAt, now)
      ) {
        candidates.push({ type: "message", threadId: event.threadId, at: config.messagedAt });
      }
      for (const item of config.openWork ?? []) {
        if (item.unreported !== true || item.listedAt === undefined) continue;
        if (!isRecent(Date.parse(item.listedAt), startedAt, now)) continue;
        candidates.push({
          type: "openWork",
          threadId: event.threadId,
          itemId: item.id,
          at: item.listedAt,
        });
      }
      for (const asked of config.approvalQuestions ?? []) {
        if (!isRecent(Date.parse(asked.askedAt), startedAt, now)) continue;
        if (asked.environmentId !== undefined) {
          candidates.push({
            type: "linkedApproval",
            threadId: event.threadId,
            requestId: asked.requestId,
            at: asked.askedAt,
          });
          continue;
        }
        candidates.push({
          type: "request",
          threadId: asked.threadId,
          requestId: asked.requestId,
          askedAt: asked.askedAt,
        });
      }
      return candidates;
    }
    default:
      return [];
  }
}

const LINE_BY_KIND: Record<NukoNotifyKind, string> = {
  approval: "Needs an approval.",
  question: "Has a question for you.",
  message: "Sent you a message.",
  routine: "Needs approval for a routine change.",
  failedNight: "Reported a failed night.",
};

/**
 * The alert's words. With the item's own text, the kind's line moves to the subtitle (a message
 * needs none: the text is the message). Text that looks like a secret is never sent to Apple,
 * and neither is text the item does not have; the kind's line stands in.
 */
function alertText(item: CurrentItem): { readonly subtitle?: string; readonly body: string } {
  const raw = item.text ?? "";
  const text = item.text == null ? null : nukoBotMessagePreview(item.text);
  if (
    text === null ||
    holdsSecretValue(raw) ||
    quotesHoldSecretValue(raw) ||
    holdsSecretValue(text)
  ) {
    return { body: LINE_BY_KIND[item.kind] };
  }
  return item.kind === "message"
    ? { body: text }
    : { subtitle: LINE_BY_KIND[item.kind], body: text };
}

function alertExpiration(quietHours: NukoQuietHours | undefined, now: number, until: number) {
  if (quietHours !== undefined) {
    // Quiet hours change on local minute boundaries. Scan only the short APNs lifetime.
    for (let at = (Math.floor(now / 60_000) + 1) * 60_000; at < until; at += 60_000) {
      if (nukoInQuietHours(quietHours, at)) return Math.floor(at / 1_000);
    }
  }
  return Math.floor(until / 1_000);
}

const notificationLevel = (item: CurrentItem, now: number) =>
  nukoNotifyDecision({
    settings: item.bot.botConfig.notifications,
    kind: item.kind,
    now,
    listOnly: item.listOnly === true,
    urgent: item.priority === "urgent",
    ...(item.surfacesAt === undefined ? {} : { surfacesAt: item.surfacesAt }),
  });

export function buildNukoPushDelivery(
  item: CurrentItem,
  environmentId: EnvironmentId,
  now: number,
  until: number,
  desktopActive = false,
  collapseId?: string,
): NukoPushEventDelivery | null {
  const level = notificationLevel(item, now);
  if (level === "off") return null;
  if (level === "list" || (desktopActive && shouldSuppressForDesktopActive(item))) {
    return {
      kind: "background",
      expiration: Math.floor(until / 1_000),
      payload: { aps: { "content-available": 1 }, body: { nukoPush: 1, environmentId } },
    };
  }
  const settings = item.bot.botConfig.notifications;
  const interruption = nukoAlertInterruption({
    settings,
    kind: item.kind,
    priority: item.priority,
  });
  const breaksQuiet = nukoBreaksQuietHours({
    settings,
    kind: item.kind,
    urgent: item.priority === "urgent",
  });
  const name = item.bot.title.slice(0, 120);
  return {
    kind: "alert",
    expiration: alertExpiration(breaksQuiet ? undefined : settings?.quietHours, now, until),
    ...(collapseId === undefined ? {} : { collapseId }),
    payload: {
      aps: {
        alert: { title: name, ...alertText(item) },
        sound: "default",
        "interruption-level": interruption.level,
        "relevance-score": interruption.relevance,
        "mutable-content": 1,
        "thread-id": item.bot.id,
        ...(item.canApprove ? { category: "NUKO_APPROVAL" } : {}),
      },
      body: {
        nukoPush: 1,
        environmentId,
        botThreadId: item.bot.id,
        threadId: item.threadId,
        kind: item.routeKind ?? item.kind,
        ...(item.requestId === undefined ? {} : { requestId: item.requestId }),
        ...(item.routineTaskId === undefined ? {} : { routineTaskId: item.routineTaskId }),
        ...(item.canApprove ? { canApprove: true } : {}),
        ...(collapseId === undefined ? {} : { deliveryId: collapseId }),
        sender: {
          threadId: item.bot.id,
          name,
          avatar: botAvatarLook(item.bot.id, item.bot.botConfig.avatar),
        },
      },
    },
  };
}

// The subscription is long-lived. Current-state reads and handling are traced per item.
export const runNukoPushEvents = Effect.fnUntraced(function* <R>(
  deliver: (item: NukoPushEventItem) => Effect.Effect<void, never, R>,
  options?: {
    readonly isDesktopActive?: (botThreadId: ThreadId, nowMs: number) => boolean;
  },
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const threads = yield* Orchestrator.OrchestratorV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const routineEvents = yield* RoutineEvents;
  const routineSubscription = yield* PubSub.subscribe(routineEvents.changed);
  const sql = yield* SqlClient.SqlClient;
  const chat = yield* Effect.serviceOption(NukoBotChat);
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const due = yield* Queue.dropping<Candidate>(GRACE_TIMERS_LIMIT);
  const scheduled = new Set<string>();
  const processed = new Map<string, number>();

  const readCurrent = Effect.fn("NukoPushEvents.readCurrent")(function* (
    candidate: Candidate,
  ): Effect.fn.Return<
    CurrentItem | null,
    ProjectionStore.ProjectionStoreV2Error | SqlError.SqlError
  > {
    const now = yield* Clock.currentTimeMillis;
    const thread = yield* projection.getThreadShell(candidate.threadId);
    if (!isLiveThread(thread)) return null;
    if (candidate.type === "message") {
      if (!isActiveBot(thread) || thread.botConfig.messagedAt !== candidate.at) return null;
      const at = Date.parse(candidate.at);
      if (!isRecent(at, startedAt, now)) return null;
      if (thread.lastVisitedAt != null && DateTime.toEpochMillis(thread.lastVisitedAt) >= at)
        return null;
      if (
        nukoCardCameWithMessage(
          thread.pendingRuntimeRequest,
          thread.latestRunStartedAt,
          candidate.at,
        )
      )
        return null;
      return {
        bot: thread,
        threadId: thread.id,
        kind: nukoBotMessageKind(thread.botConfig),
        ...(nukoBotMessageListOnly(thread.botConfig) ? { listOnly: true as const } : {}),
        ...(nukoBotMessageUrgent(thread.botConfig)
          ? { priority: "urgent" as const }
          : thread.botConfig.messagedPriority === "reply"
            ? { priority: "reply" as const }
            : {}),
        text: thread.botConfig.messagePreview,
      };
    }
    if (candidate.type === "linkedApproval") {
      if (!isActiveBot(thread) || !isRecent(Date.parse(candidate.at), startedAt, now)) return null;
      const asked = thread.botConfig.approvalQuestions?.some(
        (question) =>
          question.environmentId !== undefined &&
          question.requestId === candidate.requestId &&
          question.askedAt === candidate.at,
      );
      if (asked !== true) return null;
      return {
        bot: thread,
        threadId: thread.id,
        kind: "approval",
        routeKind: "message",
        requestId: candidate.requestId,
      };
    }
    if (candidate.type === "openWork") {
      if (!isActiveBot(thread) || !isRecent(Date.parse(candidate.at), startedAt, now)) return null;
      const item = thread.botConfig.openWork?.find(
        (entry) =>
          entry.id === candidate.itemId &&
          entry.unreported === true &&
          entry.listedAt === candidate.at,
      );
      if (item === undefined) return null;
      // Work that ended unreported is bookkeeping, not news: it goes on the list without an alert.
      return {
        bot: thread,
        threadId: thread.id,
        kind: "message",
        listOnly: true,
        text: `${item.title} ${item.outcome === undefined ? "ended" : OPEN_WORK_ENDED[item.outcome]}, not reported`,
      };
    }
    if (candidate.type === "question") {
      if (!isActiveBot(thread) || !isRecent(Date.parse(candidate.at), startedAt, now)) return null;
      if (Option.isNone(chat)) return null;
      const question = yield* chat.value
        .findQuestion(candidate.questionId)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        question?.botThreadId !== thread.id ||
        question.status !== "open" ||
        question.chiefReviewPending === true
      )
        return null;
      // The Bot's Questions setting decides, and opening it opens the Bot's chat.
      return {
        bot: thread,
        threadId: thread.id,
        kind: "question",
        routeKind: "message",
        text: question.question,
        ...(question.listOnly ? { listOnly: true } : {}),
      };
    }
    if (candidate.type === "routine") {
      if (!isActiveBot(thread) || !isRecent(Date.parse(candidate.at), startedAt, now)) return null;
      const owner = yield* findRoutineOwner(sql, candidate.taskId);
      if (owner?.botThreadId !== thread.id || owner.pendingChange?.requestedAt !== candidate.at)
        return null;
      return {
        bot: thread,
        threadId: thread.id,
        kind: "routine",
        routineTaskId: owner.taskId,
        text: owner.pendingChange.title,
      };
    }

    let parent = thread;
    const ancestors = new Set<ThreadId>([thread.id]);
    while (!isListedThreadLineage(parent.lineage)) {
      const id = parent.lineage.parentThreadId;
      if (parent.lineage.workflowStep === true || id === null || ancestors.has(id)) return null;
      const shell = yield* projection.getThreadShell(id);
      if (
        !isLiveThread(shell) ||
        (nukoIsBot(shell, true) && shell.botConfig.standbyOf !== undefined)
      )
        return null;
      ancestors.add(id);
      parent = shell;
    }
    const botId = nukoIsBot(parent) ? parent.id : parent.groupedUnderThreadId;
    if (botId == null || (nukoIsBot(thread, true) && thread.botConfig.standbyOf !== undefined))
      return null;
    const bot = botId === parent.id ? parent : yield* projection.getThreadShell(botId);
    if (!isActiveBot(bot)) return null;
    if (parent.id !== bot.id && (yield* isRoutineRunThread(sql, parent.id))) return null;

    const route = { bot, threadId: thread.id, requestId: candidate.requestId };
    if (candidate.type === "card") {
      const pending = thread.pendingRuntimeRequest;
      return pending?.id === candidate.requestId &&
        pending.userOnly === true &&
        isRecent(DateTime.toEpochMillis(pending.createdAt), startedAt, now)
        ? { ...route, kind: "question" }
        : null;
    }

    const { request, item, session } = yield* projection.getRuntimeResponseContext(
      thread.id,
      candidate.requestId,
    );
    if (request?.status !== "pending" || !isUserRequest(request.kind)) return null;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    const asked = bot.botConfig.approvalQuestions?.find(
      (question) => question.threadId === thread.id && question.requestId === request.id,
    );
    if (
      !isRecent(createdAt, startedAt, now) &&
      !(
        asked !== undefined &&
        asked.askedAt === candidate.askedAt &&
        isRecent(Date.parse(asked.askedAt), startedAt, now)
      )
    )
      return null;

    if (request.kind === "user_input") {
      const pluginPrompt = nukoIsPluginUserInput(request.nativeRequestRef ?? item?.nativeItemRef);
      // A coordinator answers its subagent's ordinary questions. Side chats and plugin prompts ask the user.
      if (
        thread.lineage.relationshipToParent === "subagent" &&
        thread.lineage.sideChat !== true &&
        !pluginPrompt
      )
        return null;
      return item?.type === "user_input_request"
        ? {
            ...route,
            kind: "question",
            // Plugin prompts can include raw shell commands; never send their text to APNs.
            ...(pluginPrompt ? {} : { text: item.questions[0]?.question }),
          }
        : null;
    }
    if (isProviderNativeSubagentThread(thread)) return null;
    // Some adapters persist the exact request and its card in separate updates.
    if (item?.type !== "approval_request" || item.status !== "waiting") return null;
    const canApprove =
      request.responseCapability.type === "live" &&
      session !== undefined &&
      session.status !== "stopped" &&
      session.status !== "error" &&
      nukoApprovalOffers(item.options, "accept") &&
      nukoApprovalOffers(item.options, "decline");
    return {
      ...route,
      kind: "approval",
      text: item.prompt ?? item.reason,
      ...(canApprove ? { canApprove: true } : {}),
      ...(thread.groupedUnderThreadId === bot.id
        ? {
            surfacesAt: nukoApprovalSurfacesAt({
              asked: asked !== undefined,
              forPerson: nukoApprovalIsForPerson(request.kind, item),
              createdAt,
            }),
          }
        : {}),
    };
  });

  const processCandidate = Effect.fn("NukoPushEvents.processCandidate")(
    function* (candidate: Candidate) {
      const now = yield* Clock.currentTimeMillis;
      for (const [key, until] of processed) {
        if (until > now) break;
        processed.delete(key);
      }
      const id = candidateId(candidate);
      if (processed.has(id)) return;
      const item = yield* readCurrent(candidate);
      if (item === null) return;
      if (item.surfacesAt !== undefined && item.surfacesAt > now) {
        if (scheduled.has(id) || scheduled.size >= GRACE_TIMERS_LIMIT) return;
        scheduled.add(id);
        yield* Effect.sleep(item.surfacesAt - now).pipe(
          Effect.andThen(Queue.offer(due, candidate)),
          Effect.ensuring(Effect.sync(() => scheduled.delete(id))),
          Effect.forkScoped,
        );
        return;
      }

      const until = now + PUSH_LIFETIME_MS;
      if (processed.size >= RECENT_ITEMS_LIMIT) {
        const oldest = processed.keys().next().value;
        if (oldest !== undefined) processed.delete(oldest);
      }
      processed.set(id, until);
      if (notificationLevel(item, now) === "off") return;
      yield* deliver({
        id,
        environmentId,
        read: Effect.gen(function* () {
          const current = yield* readCurrent(candidate);
          const at = yield* Clock.currentTimeMillis;
          return current === null || current.bot.id !== item.bot.id || at >= until
            ? null
            : buildNukoPushDelivery(
                current,
                environmentId,
                at,
                until,
                options?.isDesktopActive?.(current.bot.id, at) ?? false,
              );
        }).pipe(Effect.orElseSucceed(() => null)),
      });
    },
    Effect.catch(() => Effect.logWarning("Could not read the current Nuko push item.")),
  );

  const newCandidates = threads.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "runtime-request.updated" ||
        event.type === "turn-item.updated" ||
        event.type === "thread.metadata-updated",
    ),
    Stream.mapEffect(
      Effect.fnUntraced(function* (event) {
        const candidates = eventCandidates(event, startedAt, yield* Clock.currentTimeMillis);
        if (event.type !== "thread.metadata-updated" || candidates.length === 0) return candidates;
        const source = yield* projection.getThreadShell(event.threadId);
        return isActiveBot(source) ? candidates : [];
      }),
    ),
    Stream.flattenIterable,
    Stream.tapError(() => Effect.logWarning("Could not read Nuko push activity events.")),
    Stream.retry(Schedule.spaced("5 seconds")),
    Stream.catch(() => Stream.empty),
  );
  const routines = Stream.fromSubscription(routineSubscription).pipe(
    Stream.mapEffect(() => listRoutineOwners(sql).pipe(Effect.orElseSucceed(() => []))),
    Stream.map((owners) =>
      owners.flatMap((owner): ReadonlyArray<Candidate> =>
        owner.pendingChange === null
          ? []
          : [
              {
                type: "routine",
                threadId: owner.botThreadId,
                taskId: owner.taskId,
                at: owner.pendingChange.requestedAt,
              },
            ],
      ),
    ),
    Stream.flattenIterable,
  );
  const questions = Option.match(chat, {
    onNone: () => Stream.empty,
    onSome: (service) =>
      service.asked.pipe(
        Stream.map((asked): Candidate => ({
          type: "question",
          threadId: asked.botThreadId,
          questionId: asked.questionId,
          at: asked.createdAt,
        })),
      ),
  });
  yield* newCandidates.pipe(
    Stream.merge(routines),
    Stream.merge(questions),
    Stream.merge(Stream.fromQueue(due)),
    Stream.runForEach(processCandidate),
  );
});
