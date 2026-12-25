import type {
  EnvironmentId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  applyNukoBotChainUpdate,
  type NukoBotChainUpdate,
  type NukoBotTreeEntry,
  nukoIsBot,
  nukoReportsTo,
} from "@t3tools/contracts/nuko";
import type { NukoQuestionsWaiting } from "@t3tools/contracts/nuko/botChat";
import type {
  NukoBotToolCheck,
  NukoBotToolsMachineInspection,
} from "@t3tools/contracts/nuko/botTools";
import {
  nukoApprovalIsForPerson,
  nukoApprovalOffers,
  nukoApprovalSurfacesAt,
  nukoBotMessageKind,
  nukoNotifyLevel,
} from "@t3tools/contracts/nuko/notifications";
import * as DateTime from "effect/DateTime";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { type UpdateThreadMetadataInput, updateThreadMetadata } from "../operations/commands.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { NukoRoutineApproval } from "./routines.ts";
import * as Atom from "effect/reactivity/Atom";

import type { AtomCommand } from "../state/runtime.ts";
import type { createOptimisticThreadLifecycle } from "../state/threadLifecycle.ts";
import { type BotGroups, botWorkersBoard } from "../state/threadGrouping.ts";
import type { BotWorkerRequest } from "../state/threadRequests.ts";
import { waitsOnlyOnUserAction } from "../state/threadStatus.ts";

type ChainThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "botConfig" | "lineage">;

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * Changes whenever a Bot's tool inspection may read differently: the server bumps the revision
 * when a tool status changes, even at the same count, and a save of the names, provider or home
 * project changes what it reports too. Null for a thread that is not a Bot.
 */
export function nukoBotToolsInspectionKey(
  thread:
    | Pick<EnvironmentThreadShell, "botConfig" | "lineage" | "modelSelection">
    | null
    | undefined,
): string | null {
  if (!nukoIsBot(thread)) return null;
  const { botConfig, modelSelection } = thread;
  return JSON.stringify([
    botConfig.toolsNeedYou?.revision ?? botConfig.toolsNeedYou?.count ?? 0,
    botConfig.tools ?? null,
    modelSelection.instanceId,
    modelSelection.model,
    botConfig.homeProject ?? null,
  ]);
}

/** The secret a row's Add saves: its own name, or the Bot secret an MCP server needs. */
export const nukoBotToolSecretName = (check: NukoBotToolCheck): string | null =>
  check.kind === "secret" ? check.name : (check.secret ?? null);

/** The one button a Bot's tool row offers. `messageFirst`: a sign-in that needs a live session. */
export type NukoBotToolFixButton = "signIn" | "messageFirst" | "addSecret" | "tryAgain" | "remove";

/**
 * Which button a tool row shows, or null when it needs none. Sign in goes through the Bot's live
 * provider session. Set up and Ask the Bot get none: no check asks for them yet.
 */
export function nukoBotToolFixButton(
  check: NukoBotToolCheck,
  activeProviderThreadId: string | null,
): NukoBotToolFixButton | null {
  if (check.status !== "missing") return null;
  switch (check.fix) {
    case "signIn":
      if (check.kind !== "mcpServer") return null;
      return activeProviderThreadId === null ? "messageFirst" : "signIn";
    case "addSecret":
      return nukoBotToolSecretName(check) === null ? null : "addSecret";
    case "tryAgain":
    case "remove":
      return check.fix;
    default:
      return null;
  }
}

/**
 * What Skills & tools says about another machine: `checking` before its first answer, `live` when
 * it answered just now, `unreachable` when it did not, with the time of the last answer the Bot's
 * home kept (null when it has none since it started). `missing` counts the rows that need the user
 * in the answer shown.
 */
export type NukoMachineToolsState =
  | { readonly kind: "checking" }
  | { readonly kind: "live"; readonly checkedAt: string; readonly missing: number }
  /** It answers, but its owner has not approved the Bot there, so it checked nothing. */
  | { readonly kind: "awaitingApproval" }
  /**
   * A managed policy turns linked environments off on the home, so it did not ask; the last
   * answer is kept. `reason` is the server's denial, null from a server that sent none.
   */
  | {
      readonly kind: "linksOff";
      readonly lastCheckedAt: string | null;
      readonly reason: string | null;
      readonly missing: number;
    }
  | {
      readonly kind: "unreachable";
      readonly lastCheckedAt: string | null;
      readonly reason: string | null;
      readonly missing: number;
    };

export function nukoMachineToolsState(
  inspection: NukoBotToolsMachineInspection | null,
): NukoMachineToolsState {
  if (inspection === null) return { kind: "checking" };
  const missing = inspection.checks.filter((check) => check.status === "missing").length;
  if (inspection.reachable && inspection.checkedAt !== null)
    return { kind: "live", checkedAt: inspection.checkedAt, missing };
  if (inspection.awaitingApproval) return { kind: "awaitingApproval" };
  if (inspection.linksOff)
    return {
      kind: "linksOff",
      lastCheckedAt: inspection.checkedAt,
      reason: inspection.reason,
      missing,
    };
  return {
    kind: "unreachable",
    lastCheckedAt: inspection.checkedAt,
    reason: inspection.reason,
    missing,
  };
}

/**
 * Bots in tree order by reporting chain: each Bot, then those who report to it, top-level Bots in
 * the order given. A chain never leaves its server, so a Bot's manager is found on its own
 * machine. With no chief and no reporting links the order is exactly the one given.
 */
export function nukoBotTreeOf<T extends ChainThread>(
  candidates: ReadonlyArray<T>,
): ReadonlyArray<NukoBotTreeEntry<T>> {
  const bots = candidates.filter((bot) => nukoIsBot(bot));
  const linked = bots.some(
    (bot) => bot.botConfig?.chief === true || bot.botConfig?.reportsTo !== undefined,
  );
  if (!linked) return bots.map((bot) => ({ bot, depth: 0 }));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const bot of bots) {
    const sameMachine = bots.filter((other) => other.environmentId === bot.environmentId);
    const manager = nukoReportsTo(bot, sameMachine);
    if (manager === undefined) {
      roots.push(bot);
      continue;
    }
    const list = children.get(keyOf(manager));
    if (list === undefined) children.set(keyOf(manager), [bot]);
    else list.push(bot);
  }
  const entries: Array<NukoBotTreeEntry<T>> = [];
  const seen = new Set<string>();
  const visit = (bot: T, depth: number) => {
    if (seen.has(keyOf(bot))) return;
    seen.add(keyOf(bot));
    entries.push({ bot, depth });
    for (const child of children.get(keyOf(bot)) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  for (const bot of bots) visit(bot, 0);
  return entries;
}

/** A Bot's question cards that wait on the user, on one environment. */
export interface NukoBotQuestionsWaiting extends NukoQuestionsWaiting {
  readonly environmentId: EnvironmentId;
}

/** Each environment's waiting cards, tagged with it, for `nukoNeedsYou`. */
export const nukoQuestionsWaitingOn = (
  environmentId: EnvironmentId,
  waiting: ReadonlyArray<NukoQuestionsWaiting> | null | undefined,
): ReadonlyArray<NukoBotQuestionsWaiting> =>
  (waiting ?? []).map((bot) => ({ ...bot, environmentId }));

export interface NukoNeedsYouItem<T> {
  readonly key: string;
  readonly bot: T;
  /** The worker that waits; null when the Bot itself waits. */
  readonly worker: T | null;
  /**
   * `approval`: a permission request. `question`: a question for the user. `guest`: a guest's
   * message to send or dismiss. `message`: the Bot told the user something they have not read.
   * `routine`: a routine change of the Bot's that runs faster than hourly, waiting for approval.
   */
  readonly kind: "approval" | "question" | "action" | "guest" | "message" | "routine" | "tools";
  readonly waitingOn?: string;
  /** For `tools`, one item per Bot: how many of its own skills and tools need the user. */
  readonly toolsCount?: number;
  /** The routine that waits, for `routine`. */
  readonly routine?: {
    readonly title: string;
    readonly id?: ScheduledTaskId;
    readonly requestId?: string;
  };
  /** When the request or message arrived; the thread's last change when the shell has no time. */
  readonly since: string;
  /** The Bot's question to the user about its worker's approval. */
  readonly question?: string;
  /** For a Bot's question card: the owner's answer to it did not reach the Bot. */
  readonly answerFailed?: true;
  /** The question card the item stands for, the Bot's newest open one. */
  readonly questionId?: string;
  readonly moreQuestions?: number;
  readonly machine?: string;
  /** For a worker's approval: when it became the user's (epoch ms), for notifying once. */
  readonly surfacedAt?: number;
  /** For a worker's approval: the exact request the row stands for. */
  readonly requestId?: RuntimeRequestId;
  readonly work?: { readonly id: string; readonly title: string; readonly thread: ScopedThreadRef };
  /** The worker's approval the row stands for, so its Yes and No answer that exact request. */
  readonly approval?: {
    readonly thread: ScopedThreadRef;
    readonly requestId: RuntimeRequestId;
    /** False when the provider can no longer take an answer. */
    readonly live: boolean;
    /** Whether the request offers a one-time accept (Yes) and a decline (No). */
    readonly yes: boolean;
    readonly no: boolean;
    /** What it asks for, so "Always allow next time" can name the rule it adds. */
    readonly requestKind: string;
    readonly detail?: string;
  };
}

type WaitingThread = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "pendingBackgroundTasks"
  | "pendingUserInputAt"
  | "updatedAt"
> & { readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> };

export function nukoUserActionWait(
  thread: WaitingThread,
): Pick<NukoNeedsYouItem<unknown>, "since" | "waitingOn"> | null {
  if (!thread.hasPendingUserInput || !waitsOnlyOnUserAction(thread)) return null;
  let newest: { readonly at: string; readonly description: string | undefined } | null = null;
  for (const task of thread.pendingBackgroundTasks ?? []) {
    if (task.needsUserAction !== true) continue;
    const at = task.needsUserActionAt ?? "";
    if (newest === null || at > newest.at) newest = { at, description: task.description?.trim() };
  }
  const waitingOn = newest?.description;
  return {
    since: thread.pendingUserInputAt ?? thread.updatedAt,
    ...(waitingOn === undefined || waitingOn.length === 0 ? {} : { waitingOn }),
  };
}

const requestTime = (thread: WaitingThread) => {
  const request = thread.source?.pendingRuntimeRequest;
  return request == null ? thread.updatedAt : DateTime.formatIso(request.createdAt);
};

/**
 * What a thread waits on the user for, if anything. A worker's approvals are its Bot's first; they
 * reach the user through `nukoWorkerApprovalItems`. A worker's question notifies the user at once,
 * so it is listed at once: something waiting on the user is never invisible.
 */
function waitingOn(
  thread: WaitingThread,
  asWorker: boolean,
): Pick<NukoNeedsYouItem<unknown>, "kind" | "since" | "waitingOn"> | null {
  if (thread.hasPendingApprovals && !asWorker)
    return { kind: "approval", since: requestTime(thread) };
  const wait = nukoUserActionWait(thread);
  if (wait !== null) return { kind: "action", ...wait };
  if (thread.hasPendingUserInput) return { kind: "question", since: requestTime(thread) };
  if (thread.pendingSubagentRequest != null) {
    return {
      kind: thread.pendingSubagentRequest === "approval" ? "approval" : "question",
      since: thread.updatedAt,
    };
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return { kind: "guest", since: thread.updatedAt };
  return null;
}

/**
 * A message the Bot sent that the user has not read; a Bot never opened has read nothing. A kind
 * of message the owner turned off for this Bot is not listed.
 */
function nukoUnreadBotMessage(
  bot: Pick<EnvironmentThreadShell, "botConfig" | "lastVisitedAt">,
): string | null {
  const kind = nukoBotMessageKind(bot.botConfig);
  if (nukoNotifyLevel(bot.botConfig?.notifications, kind) === "off") return null;
  const messagedAt = bot.botConfig?.messagedAt;
  if (messagedAt === undefined || Number.isNaN(Date.parse(messagedAt))) return null;
  if (!bot.lastVisitedAt) return messagedAt;
  const visitedAt = Date.parse(bot.lastVisitedAt);
  return Number.isNaN(visitedAt) || Date.parse(messagedAt) > visitedAt ? messagedAt : null;
}

export function nukoDismissMessageVisit(item: {
  readonly kind: string;
  readonly since: string;
  readonly bot: Pick<EnvironmentThreadShell, "environmentId" | "id">;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: ThreadId; readonly visitedAt: string };
} | null {
  if (item.kind !== "message") return null;
  return {
    environmentId: item.bot.environmentId,
    input: { threadId: item.bot.id, visitedAt: item.since },
  };
}

const failedCardsOf = (
  cards: NukoBotQuestionsWaiting,
): ReadonlyArray<{
  readonly questionId?: string;
  readonly question?: string;
  readonly answeredAt: string;
}> => cards.failedCards ?? [{ ...cards.failedCard, answeredAt: cards.since }];

/**
 * What waits on the user across every Bot, newest first: approvals, questions and guest messages
 * of a Bot and its workers, and a message from the Bot they have not read. A Bot speaks from a
 * private turn only when it matters, so that is where its questions arrive.
 */
export function nukoNeedsYou<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
  routineApprovals: ReadonlyArray<NukoRoutineApproval> = [],
  workerApprovals: ReadonlyArray<NukoNeedsYouItem<T>> = [],
  questionsWaiting: ReadonlyArray<NukoBotQuestionsWaiting> = [],
): ReadonlyArray<NukoNeedsYouItem<T>> {
  const items: Array<NukoNeedsYouItem<T>> = [];
  for (const approval of routineApprovals) {
    const bot = groups.bots.find(
      (candidate) =>
        candidate.environmentId === approval.environmentId && candidate.id === approval.botThreadId,
    );
    if (bot === undefined) continue;
    items.push({
      key: `routine:${approval.environmentId}:${approval.taskId}`,
      bot,
      worker: null,
      kind: "routine",
      routine: {
        title: approval.title,
        id: approval.taskId,
        ...(approval.requestId === undefined ? {} : { requestId: approval.requestId }),
      },
      since: approval.requestedAt,
    });
  }
  for (const bot of groups.bots) {
    const key = keyOf(bot);
    const cards = questionsWaiting.find(
      (waiting) => waiting.environmentId === bot.environmentId && waiting.threadId === bot.id,
    );
    const wait = waitingOn(bot, false);
    const own = wait?.kind === "action" && cards?.newest != null ? null : wait;
    const unread = own === null ? nukoUnreadBotMessage(bot) : null;
    if (own !== null) items.push({ key, bot, worker: null, ...own });
    else if (unread !== null)
      items.push({ key, bot, worker: null, kind: "message", since: unread });
    // Question cards wait in the Bot's chat; a pending request of its own is listed above.
    if (cards?.newest != null && own?.kind !== "question")
      items.push({
        key: `questions:${key}`,
        bot,
        worker: null,
        kind: "question",
        since: cards.since,
        question: cards.newest.question,
        questionId: cards.newest.questionId,
        moreQuestions: cards.count - cards.failed - 1,
      });
    if (cards !== undefined && cards.failed > 0)
      for (const { answeredAt, ...card } of failedCardsOf(cards))
        items.push({
          key: `failed:${key}:${card.questionId ?? ""}`,
          bot,
          worker: null,
          kind: "question",
          since: answeredAt,
          answerFailed: true,
          ...card,
        });
    const toolsNeedYou = bot.botConfig?.toolsNeedYou;
    if (toolsNeedYou !== undefined)
      items.push({
        key: `tools:${key}`,
        bot,
        worker: null,
        kind: "tools",
        toolsCount: toolsNeedYou.count,
        since: toolsNeedYou.since,
      });
    const board = botWorkersBoard(groups, key);
    // The board keeps a worker with a question working, since its Bot answers it first.
    for (const worker of [...board.needsYou, ...board.working]) {
      const waiting = waitingOn(worker, true);
      if (waiting !== null) items.push({ key: keyOf(worker), bot, worker, ...waiting });
    }
  }
  items.push(...workerApprovals);
  return items.sort((left, right) => right.since.localeCompare(left.since));
}

/** Shorter would flash rows the Bot handles. The rule lives with the notification settings. */
export { NUKO_BOT_APPROVAL_GRACE_MS } from "@t3tools/contracts/nuko/notifications";

/** A worker's open approval, with the Bot it belongs to. */
export interface NukoBotWorkerRequest {
  readonly botKey: string;
  readonly request: BotWorkerRequest;
}

/** Every open approval of the given Bots' workers, from each Bot's own request atom. */
export function createNukoBotsWorkerRequestsAtom(
  botWorkerRequestsAtom: (
    ref: ScopedThreadRef | null,
  ) => Atom.Atom<ReadonlyArray<BotWorkerRequest>>,
) {
  const family = Atom.family((botKeys: string) =>
    Atom.make((get): ReadonlyArray<NukoBotWorkerRequest> =>
      (JSON.parse(botKeys) as Array<ScopedThreadRef>).flatMap((ref) =>
        get(botWorkerRequestsAtom(ref)).map((request) => ({
          botKey: scopedThreadKey(ref),
          request,
        })),
      ),
    ),
  );
  return <T extends Pick<EnvironmentThreadShell, "environmentId" | "id">>(bots: ReadonlyArray<T>) =>
    family(JSON.stringify(bots.map((bot) => scopeThreadRef(bot.environmentId, bot.id))));
}

/**
 * The needs-you rows for approvals of the Bots' workers on other machines. What a Bot asked about
 * comes from the Bot's own saved questions, so it shows without a connection to the worker's
 * machine. An approval it has not handled comes from the worker, once `NUKO_BOT_APPROVAL_GRACE_MS`
 * passed. `nextChangeAt` is when a waiting one will show.
 */
export function nukoLinkedWorkerApprovalItems<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
  threads: ReadonlyArray<T>,
  now: number,
): { readonly items: ReadonlyArray<NukoNeedsYouItem<T>>; readonly nextChangeAt: number | null } {
  const shells = new Map(threads.map((thread) => [keyOf(thread), thread]));
  const items = new Map<string, NukoNeedsYouItem<T>>();
  let nextChangeAt: number | null = null;
  for (const bot of groups.bots) {
    const openWork = bot.botConfig?.openWork ?? [];
    const isLive = (work: (typeof openWork)[number]) =>
      work.state === "running" || work.state === "needsInput";
    for (const asked of bot.botConfig?.approvalQuestions ?? []) {
      if (asked.environmentId === undefined) continue;
      const known = openWork.filter(
        (work) => work.environmentId === asked.environmentId && work.threadId === asked.threadId,
      );
      const work = known.find(isLive);
      const mayBeHidden = known.length === 0 && (bot.botConfig?.openWorkHidden ?? 0) > 0;
      if (work === undefined && !mayBeHidden) continue;
      const thread = scopeThreadRef(asked.environmentId, asked.threadId);
      const worker = shells.get(scopedThreadKey(thread));
      const request = worker?.source.pendingRuntimeRequest;
      const key = `${scopedThreadKey(thread)}:${asked.requestId}`;
      items.set(key, {
        key,
        bot,
        worker: worker ?? null,
        kind:
          request?.id === asked.requestId && request.kind === "user_input"
            ? "question"
            : "approval",
        requestId: asked.requestId,
        work: {
          id: work?.id ?? asked.requestId,
          title: worker?.title ?? work?.title ?? bot.title,
          thread,
        },
        since: asked.askedAt,
        question: asked.question,
        ...(work?.machine === undefined ? {} : { machine: work.machine }),
      });
    }
    for (const work of openWork) {
      if (work.environmentId === undefined || work.environmentId === bot.environmentId) continue;
      if (!isLive(work)) continue;
      const worker = shells.get(scopedThreadKey(scopeThreadRef(work.environmentId, work.threadId)));
      const request = worker?.source.pendingRuntimeRequest;
      if (worker === undefined || !worker.hasPendingApprovals || request == null) continue;
      const key = `${keyOf(worker)}:${request.id}`;
      if (items.has(key)) continue;
      const createdAt = DateTime.toEpochMillis(request.createdAt);
      const due = nukoApprovalSurfacesAt({
        asked: false,
        forPerson: nukoApprovalIsForPerson(request.kind),
        createdAt,
      });
      if (now < due) {
        nextChangeAt = Math.min(nextChangeAt ?? due, due);
        continue;
      }
      items.set(key, {
        key,
        bot,
        worker,
        kind: "approval",
        requestId: request.id,
        since: DateTime.formatIso(request.createdAt),
        ...(work.machine === undefined ? {} : { machine: work.machine }),
      });
    }
  }
  return { items: [...items.values()], nextChangeAt };
}

export function nukoWorkerApprovalItems<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
  requests: ReadonlyArray<NukoBotWorkerRequest>,
  now: number,
): { readonly items: ReadonlyArray<NukoNeedsYouItem<T>>; readonly nextChangeAt: number | null } {
  const items: Array<NukoNeedsYouItem<T>> = [];
  let nextChangeAt: number | null = null;
  for (const { botKey, request } of requests) {
    const bot = groups.bots.find((candidate) => keyOf(candidate) === botKey);
    if (bot === undefined) continue;
    const board = botWorkersBoard(groups, botKey);
    const worker = [...board.needsYou, ...board.working, ...board.done].find(
      (candidate) =>
        candidate.environmentId === request.thread.environmentId &&
        candidate.id === request.thread.threadId,
    );
    if (worker === undefined) continue;
    const { approval } = request;
    const asked = bot.botConfig?.approvalQuestions?.find(
      (open) => open.threadId === worker.id && open.requestId === approval.requestId,
    );
    const createdAt = Date.parse(approval.createdAt);
    const person = nukoApprovalIsForPerson(approval.requestKind, approval);
    const due = nukoApprovalSurfacesAt({
      asked: asked !== undefined,
      forPerson: person,
      createdAt,
    });
    if (!(now >= due)) {
      if (!Number.isNaN(due))
        nextChangeAt = nextChangeAt === null ? due : Math.min(nextChangeAt, due);
      continue;
    }
    items.push({
      key: `${keyOf(worker)}:${approval.requestId}`,
      bot,
      worker,
      kind: "approval",
      requestId: approval.requestId,
      since: asked?.askedAt ?? approval.createdAt,
      surfacedAt: asked !== undefined ? Date.parse(asked.askedAt) : person ? createdAt : due,
      ...(asked === undefined
        ? {}
        : {
            question: asked.question,
            approval: {
              thread: request.thread,
              requestId: approval.requestId,
              live: approval.responseCapability === "live",
              // A request that offers no one-time accept (only "always allow") gets no Yes: the owner
              // answers it on the worker, where every choice it offers is shown.
              yes: nukoApprovalOffers(approval.options, "accept"),
              no: nukoApprovalOffers(approval.options, "decline"),
              requestKind: approval.requestKind,
              ...(approval.detail === undefined ? {} : { detail: approval.detail }),
            },
          }),
    });
  }
  return { items, nextChangeAt };
}

type OptimisticLifecycle = ReturnType<typeof createOptimisticThreadLifecycle>;

export const nukoSetBotChain = (
  command: UpdateThreadMetadataInput & { readonly nukoBotChain: NukoBotChainUpdate },
) => updateThreadMetadata(command);

/** Sets a Bot's title, whom it reports to, or whether it is the chief. */
export function nukoThreadCommands<A extends { readonly sequence: number }, CE>(input: {
  readonly optimistic: OptimisticLifecycle;
  readonly setNukoBotChain: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: Parameters<typeof nukoSetBotChain>[0];
    },
    A,
    CE
  >;
}) {
  return {
    setNukoBotChain: input.optimistic.wrap(input.setNukoBotChain, (command) => (thread) => ({
      ...thread,
      botConfig: !nukoIsBot(thread, true)
        ? thread.botConfig
        : applyNukoBotChainUpdate(thread.botConfig, command.nukoBotChain),
    })),
  };
}
