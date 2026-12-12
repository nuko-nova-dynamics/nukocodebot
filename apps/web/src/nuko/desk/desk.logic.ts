import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  NukoBotQuestionsWaiting,
  NukoNeedsYouItem,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { botProgressLine } from "@t3tools/client-runtime/state/bot-avatar";
import {
  type EnvironmentThreadShell,
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { type BotGroups, botWorkersBoard } from "@t3tools/client-runtime/state/thread-grouping";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import {
  type EnvironmentId,
  isBotChatMessage,
  isBotPeerMessage,
  type NukoBotChatState,
  type NukoBotQuestion,
  type NukoInstructionsProposal,
  type NukoProactiveProposal,
  type NukoProposalsWaiting,
  nukoBotMessagePreview,
  nukoIsBot,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * One card on the Desk: a needs-you item; a card from a Bot's chat (a question or draft, a change
 * to its instructions, a suggestion); or a Bot's open work waiting for input (`work`).
 */
export type DeskItem<T> = Omit<NukoNeedsYouItem<T>, "kind"> & {
  readonly kind: NukoNeedsYouItem<T>["kind"] | "work" | "proposal" | "suggestion";
  /** For `work`: the thread that waits. */
  readonly work?: { readonly id: string; readonly title: string; readonly thread: ScopedThreadRef };
  /** The Bot's question card as its chat draws it: options, draft, multiple choice. */
  readonly card?: NukoBotQuestion;
  /** For `proposal`: the change to its instructions. */
  readonly proposal?: NukoInstructionsProposal;
  /** For `suggestion`: the proactive suggestion. */
  readonly suggestion?: NukoProactiveProposal;
  /**
   * For a question asked through a pending request: the request its card shows, the thread's
   * oldest. The shell names only the newest, so the card and its confirmation are tied to this.
   */
  readonly questionRequest?: { readonly thread: ScopedThreadRef; readonly requestId: string };
};

/** What a Bot's chat holds that may wait on the user; null while it has not loaded. */
export interface DeskBotCards {
  readonly chat: Pick<NukoBotChatState, "proposals" | "questions"> | null;
  readonly suggestions: ReadonlyArray<NukoProactiveProposal> | null;
}

/**
 * Exactly the open card the server's waiting list names for the Bot. The chat state also lists
 * cards held while linked machines decide a shared subject, and nothing there marks them.
 */
const isNamedOpenCard = (
  card: Pick<NukoBotQuestion, "questionId">,
  counted: NukoBotQuestionsWaiting | undefined,
) => counted?.newest != null && card.questionId === counted.newest.questionId;

/** A Needs you row that stands for a Bot's question cards as a whole: the newest one, or a count. */
const isQuestionSummary = <T>(item: DeskItem<T>) =>
  item.kind === "question" &&
  item.worker === null &&
  (item.questionId !== undefined || item.answerFailed === true);

/** A Bots' waiting proposals or suggestions as the server lists them, with one entry per machine. */
export type DeskProposalsWaiting = NukoProposalsWaiting & { readonly environmentId: EnvironmentId };

/**
 * Each Bot's open proposals and pending suggestions, as the server lists them across Bots: one
 * Needs you item per card, keyed as its card on the Desk. So a Bot with nothing else waiting is
 * counted, and the Desk opens its chat for the cards themselves.
 */
export function proposalNeedsYouItems<T extends EnvironmentThreadShell>(
  bots: ReadonlyArray<T>,
  waiting: ReadonlyArray<DeskProposalsWaiting>,
): ReadonlyArray<DeskItem<T>> {
  const botByKey = new Map(bots.map((bot) => [keyOf(bot), bot] as const));
  return waiting.flatMap((entry) => {
    const botKey = scopedThreadKey(scopeThreadRef(entry.environmentId, entry.threadId));
    const bot = botByKey.get(botKey);
    if (bot === undefined) return [];
    return [
      ...entry.proposals.map((proposal): DeskItem<T> => ({
        key: `proposal:${botKey}:${proposal.proposalId}`,
        bot,
        worker: null,
        kind: "proposal",
        since: proposal.createdAt,
      })),
      ...entry.suggestions.map((suggestion): DeskItem<T> => ({
        key: `suggestion:${botKey}:${suggestion.proposalId}`,
        bot,
        worker: null,
        kind: "suggestion",
        since: suggestion.createdAt,
      })),
    ];
  });
}

/**
 * Each Bot's waiting cards from its chat, in place of the Needs you rows that stand for them. A
 * question row gives way once the chat loads; a proposal or suggestion row only to its own card,
 * since the chat lists a bounded number and an open one past that bound must stay listed.
 */
export function mergeBotCards<T extends EnvironmentThreadShell>(
  items: ReadonlyArray<DeskItem<T>>,
  bots: ReadonlyArray<T>,
  cardsByBot: ReadonlyMap<string, DeskBotCards>,
  waiting: ReadonlyArray<NukoBotQuestionsWaiting>,
): ReadonlyArray<DeskItem<T>> {
  const cards: Array<DeskItem<T>> = [];
  for (const bot of bots) {
    const botKey = keyOf(bot);
    const botCards = cardsByBot.get(botKey);
    const counted = waiting.find(
      (entry) => entry.environmentId === bot.environmentId && entry.threadId === bot.id,
    );
    for (const card of botCards?.chat?.questions ?? []) {
      if (card.closed !== undefined) continue;
      const failed = card.status !== "open" && card.delivery === "failed";
      if (card.status !== "open" && !failed) continue;
      if (failed ? (counted?.failed ?? 0) === 0 : !isNamedOpenCard(card, counted)) continue;
      cards.push({
        key: `card:${botKey}:${card.questionId}`,
        bot,
        worker: null,
        kind: "question",
        since: failed ? (card.answeredAt ?? card.createdAt) : card.createdAt,
        question: card.question,
        questionId: card.questionId,
        card,
        ...(failed ? { answerFailed: true as const } : {}),
      });
    }
    for (const proposal of botCards?.chat?.proposals ?? []) {
      if (proposal.status !== "open") continue;
      cards.push({
        key: `proposal:${botKey}:${proposal.proposalId}`,
        bot,
        worker: null,
        kind: "proposal",
        since: proposal.createdAt,
        proposal,
      });
    }
    for (const suggestion of botCards?.suggestions ?? []) {
      if (suggestion.state !== "pending") continue;
      cards.push({
        key: `suggestion:${botKey}:${suggestion.proposalId}`,
        bot,
        worker: null,
        kind: "suggestion",
        since: suggestion.createdAt,
        suggestion,
      });
    }
  }
  // A proposal or suggestion row and its card share one key.
  const cardKeys = new Set(cards.map((card) => card.key));
  const rows = items.filter((item) => {
    if (item.kind === "proposal") return item.proposal !== undefined || !cardKeys.has(item.key);
    if (item.kind === "suggestion") return item.suggestion !== undefined || !cardKeys.has(item.key);
    return !(isQuestionSummary(item) && cardsByBot.get(keyOf(item.bot))?.chat != null);
  });
  return [...rows, ...cards];
}

/** Informational items wait behind the ones that need a decision. */
const INFORMATIONAL: ReadonlySet<DeskItem<unknown>["kind"]> = new Set(["unreported", "message"]);

/** The threads a needs-you item stands for, so open work on one of them is not listed twice. */
function threadsOf<T extends EnvironmentThreadShell>(item: DeskItem<T>): ReadonlyArray<string> {
  const keys = [keyOf(item.bot)];
  if (item.worker !== null) keys.push(keyOf(item.worker));
  if (item.approval !== undefined) keys.push(scopedThreadKey(item.approval.thread));
  if (item.openWork !== undefined) keys.push(scopedThreadKey(item.openWork.thread));
  if (item.work !== undefined) keys.push(scopedThreadKey(item.work.thread));
  return keys;
}

/** When a thread's question to the user arrived. */
const questionTime = (thread: EnvironmentThreadShell) => {
  const request = thread.source.pendingRuntimeRequest;
  return request == null
    ? (thread.pendingUserInputAt ?? thread.updatedAt)
    : DateTime.formatIso(request.createdAt);
};

/**
 * The needs-you items plus each Bot's open work waiting for input that no item stands for. With
 * a shell, the shell is read: its question is listed, its approvals wait for the needs-you items,
 * which keep the Bot's time to answer first. Decisions before news, newest first.
 */
export function buildDeskQueue<T extends EnvironmentThreadShell>(input: {
  readonly items: ReadonlyArray<DeskItem<T>>;
  readonly groups: Pick<BotGroups<T>, "bots">;
  /** Every thread shell this client holds, by scoped thread key. */
  readonly shellByKey: ReadonlyMap<string, T>;
}): ReadonlyArray<DeskItem<T>> {
  const queue: Array<DeskItem<T>> = [];
  const seenKeys = new Set<string>();
  const representedThreads = new Set<string>();
  for (const item of input.items) {
    if (seenKeys.has(item.key)) continue;
    seenKeys.add(item.key);
    queue.push(item);
    for (const key of threadsOf(item)) representedThreads.add(key);
  }
  for (const bot of input.groups.bots) {
    for (const work of bot.botConfig?.openWork ?? []) {
      if (work.state !== "needsInput") continue;
      const thread = scopeThreadRef(work.environmentId ?? bot.environmentId, work.threadId);
      const threadKey = scopedThreadKey(thread);
      if (representedThreads.has(threadKey)) continue;
      const shell = input.shellByKey.get(threadKey);
      if (shell !== undefined && !shell.hasPendingUserInput) continue;
      representedThreads.add(threadKey);
      queue.push({
        key: `work:${keyOf(bot)}:${work.id}`,
        bot,
        worker: shell ?? null,
        kind: shell === undefined ? "work" : "question",
        work: { id: work.id, title: shell?.title ?? work.title, thread },
        since: shell === undefined ? work.changedAt : questionTime(shell),
        ...(work.machine === undefined ? {} : { machine: work.machine }),
      });
    }
  }
  return queue.toSorted(deskQueueOrder);
}

/**
 * The one decision a card stands for. The sidebar reuses one item key for each of a Bot's question
 * cards, so a confirmation is tied to the question or request itself.
 */
export function deskDecisionKey<T extends EnvironmentThreadShell>(item: DeskItem<T>): string {
  if (item.questionId !== undefined) return `question:${keyOf(item.bot)}:${item.questionId}`;
  if (item.questionRequest !== undefined)
    return `request:${scopedThreadKey(item.questionRequest.thread)}:${item.questionRequest.requestId}`;
  if (item.approval !== undefined)
    return `approval:${scopedThreadKey(item.approval.thread)}:${item.approval.requestId}`;
  if (item.openWork !== undefined) return `open-work:${keyOf(item.bot)}:${item.openWork.id}`;
  if (item.proposal !== undefined) return `proposal:${keyOf(item.bot)}:${item.proposal.proposalId}`;
  if (item.suggestion !== undefined)
    return `suggestion:${keyOf(item.bot)}:${item.suggestion.proposalId}`;
  return `item:${item.key}`;
}

/** Changes when a decided item asks again: a new arrival time, or an answer that did not arrive. */
const decisionSignature = <T extends EnvironmentThreadShell>(item: DeskItem<T>) =>
  `${item.since}|${item.answerFailed === true ? "failed" : ""}`;

/** How long a confirmation stays after its decision, even once its item left the queue. */
export const DESK_CONFIRMATION_MS = 5_000;
/**
 * How long a confirmation stays when its item asks again at once (a Bot that answers and asks the
 * next question within a second), so the user sees the answer landed before the next question.
 */
export const DESK_CONFIRMATION_MIN_MS = 1_800;
/** The last part of either time, in which it fades out. */
export const DESK_CONFIRMATION_FADE_MS = 220;

const phaseAt = (elapsed: number, until: number): "shown" | "fading" | "gone" =>
  elapsed >= until ? "gone" : elapsed >= until - DESK_CONFIRMATION_FADE_MS ? "fading" : "shown";

/** A decision taken on the Desk, shown as a confirmation in place of its card. */
export interface DeskConfirmation<T> {
  readonly label: string;
  readonly signature: string;
  /** The item decided, so the confirmation can stay after the item left the queue. */
  readonly item: DeskItem<T>;
  /** Epoch ms. */
  readonly decidedAt: number;
}

export function deskConfirmation<T extends EnvironmentThreadShell>(
  item: DeskItem<T>,
  label: string,
  decidedAt: number,
): DeskConfirmation<T> {
  return { label, signature: decisionSignature(item), item, decidedAt };
}

/**
 * Where a confirmation stands: shown while its item is still listed as decided, and for
 * `DESK_CONFIRMATION_MS` after the decision once the item left (the server can drop the item
 * before the decision call returns), fading at the end. When the item asks again it stays only
 * until `DESK_CONFIRMATION_MIN_MS`, and an answer that did not arrive brings its card back at once.
 */
export function deskConfirmationPhase<T extends EnvironmentThreadShell>(
  confirmation: DeskConfirmation<T>,
  queue: ReadonlyArray<DeskItem<T>>,
  now: number,
): "shown" | "fading" | "gone" {
  const key = deskDecisionKey(confirmation.item);
  const listed = queue.find((item) => deskDecisionKey(item) === key);
  const elapsed = now - confirmation.decidedAt;
  if (listed !== undefined) {
    if (decisionSignature(listed) !== confirmation.signature) {
      return listed.answerFailed === true ? "gone" : phaseAt(elapsed, DESK_CONFIRMATION_MIN_MS);
    }
    // A failed answer still listed was retried and failed again with the same signature: let the
    // confirmation run out on time so the card's retry comes back.
    if (listed.answerFailed !== true) return "shown";
  }
  return phaseAt(elapsed, DESK_CONFIRMATION_MS);
}

/** The confirmations still to show. Returns the same map when nothing changed. */
export function pruneDeskConfirmations<T extends EnvironmentThreadShell>(
  confirmations: ReadonlyMap<string, DeskConfirmation<T>>,
  queue: ReadonlyArray<DeskItem<T>>,
  now: number,
): ReadonlyMap<string, DeskConfirmation<T>> {
  if (confirmations.size === 0) return confirmations;
  const kept = new Map(
    [...confirmations].filter(
      ([, confirmation]) => deskConfirmationPhase(confirmation, queue, now) !== "gone",
    ),
  );
  return kept.size === confirmations.size ? confirmations : kept;
}

/** When the next confirmation that outlived its item starts fading or goes; null for none. */
export function deskConfirmationsNextChange<T extends EnvironmentThreadShell>(
  confirmations: ReadonlyMap<string, DeskConfirmation<T>>,
  queue: ReadonlyArray<DeskItem<T>>,
  now: number,
): number | null {
  // Items still listed as decided wait for the server; one that asks again runs out on the short
  // time; failed answers and items that left run out on the full time.
  // The first item per decision, as deskConfirmationPhase finds it.
  const listedByKey = new Map(
    queue.toReversed().map((item) => [deskDecisionKey(item), item] as const),
  );
  const times = [...confirmations.values()]
    .flatMap((confirmation) => {
      const listed = listedByKey.get(deskDecisionKey(confirmation.item));
      const asksAgain =
        listed !== undefined &&
        listed.answerFailed !== true &&
        decisionSignature(listed) !== confirmation.signature;
      if (listed !== undefined && listed.answerFailed !== true && !asksAgain) return [];
      const until = asksAgain ? DESK_CONFIRMATION_MIN_MS : DESK_CONFIRMATION_MS;
      return [
        confirmation.decidedAt + until - DESK_CONFIRMATION_FADE_MS,
        confirmation.decidedAt + until,
      ];
    })
    .filter((time) => time > now);
  return times.length === 0 ? null : Math.min(...times);
}

/** The queue's order: decisions before news, newest first within each. */
export const deskQueueOrder = <T>(left: DeskItem<T>, right: DeskItem<T>) => {
  const rank = Number(INFORMATIONAL.has(left.kind)) - Number(INFORMATIONAL.has(right.kind));
  return rank !== 0 ? rank : right.since.localeCompare(left.since);
};

/**
 * The pending request an approval card stands for, matched by its exact request id; null when the
 * item names no request or the thread's pending list does not hold that one. A card never answers
 * another request of the same thread.
 */
export function deskPendingApproval<
  T extends EnvironmentThreadShell,
  A extends { readonly requestId: string },
>(item: DeskItem<T>, approvals: ReadonlyArray<A>): A | null {
  if (item.kind !== "approval") return null;
  const requestId =
    item.approval?.requestId ??
    item.requestId ??
    (item.worker === null ? item.bot.source.pendingRuntimeRequest?.id : undefined);
  if (requestId == null) return null;
  return approvals.find((approval) => approval.requestId === requestId) ?? null;
}

/**
 * The thread an item's own question waits in: a worker's question in the worker, open work in its
 * thread, else the Bot's chat. Null for items that hold no runtime question of their own: a Bot's
 * question cards (they carry a card id) and anything not a question.
 */
export function deskQuestionThread<T extends EnvironmentThreadShell>(
  item: DeskItem<T>,
): ScopedThreadRef | null {
  if (item.kind !== "question" || item.questionId !== undefined || item.answerFailed === true) {
    return null;
  }
  if (item.work !== undefined) return item.work.thread;
  const thread = item.worker ?? item.bot;
  return thread.hasPendingUserInput ? scopeThreadRef(thread.environmentId, thread.id) : null;
}

/** A pending question request as the chat holds it, reduced to what the Desk reads. */
interface DeskQuestionRequest {
  readonly createdAt: string;
  readonly questions: ReadonlyArray<unknown>;
}

/**
 * The question a card shows, as the chat's question panel shows it: the oldest pending request,
 * at the question the user has reached in it, with how many questions wait after that one, in
 * this request and the ones behind it. Null when nothing is pending.
 */
export function deskPendingQuestion<R extends DeskQuestionRequest>(
  userInputs: ReadonlyArray<R>,
  questionIndex: number,
): { readonly request: R; readonly index: number; readonly more: number } | null {
  const ordered = userInputs.toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  const request = ordered[0];
  if (request === undefined || request.questions.length === 0) return null;
  const index = Math.min(Math.max(0, questionIndex), request.questions.length - 1);
  const later = ordered.slice(1).reduce((count, next) => count + next.questions.length, 0);
  return { request, index, more: request.questions.length - 1 - index + later };
}

/**
 * The threads whose pending requests the Desk reads: one per question it answers in place, in a
 * stable order.
 */
export function deskQuestionThreads<T extends EnvironmentThreadShell>(
  queue: ReadonlyArray<DeskItem<T>>,
): ReadonlyArray<ScopedThreadRef> {
  const byKey = new Map<string, ScopedThreadRef>();
  for (const item of queue) {
    const thread = deskQuestionThread(item);
    if (thread !== null) byKey.set(scopedThreadKey(thread), thread);
  }
  return [...byKey.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([, thread]) => thread);
}

/**
 * Each question the Desk answers in place, tied to the request its card shows: the thread's
 * oldest, with that request's time. The shell's time is the newest request's, so without this a
 * card would keep one key while it moves from one request to the next. Items whose requests have
 * not loaded stay as they are. Decisions before news, newest first.
 */
export function withDeskQuestionRequests<T extends EnvironmentThreadShell>(
  queue: ReadonlyArray<DeskItem<T>>,
  requestsByThread: ReadonlyMap<
    string,
    ReadonlyArray<DeskQuestionRequest & { readonly requestId: string }>
  >,
): ReadonlyArray<DeskItem<T>> {
  return queue
    .map((item) => {
      const thread = deskQuestionThread(item);
      const requests = thread === null ? undefined : requestsByThread.get(scopedThreadKey(thread));
      const shown = requests === undefined ? null : deskPendingQuestion(requests, 0);
      if (thread === null || shown === null) return item;
      return {
        ...item,
        since: shown.request.createdAt,
        questionRequest: { thread, requestId: shown.request.requestId },
      };
    })
    .toSorted(deskQueueOrder);
}

/**
 * The Bots whose chats the Desk opens for their cards: those with something waiting on the user,
 * as Needs you lists it. An idle Bot's chat stays closed, so the Desk does not watch every Bot.
 */
export function deskBotsToLoad<T extends EnvironmentThreadShell>(
  bots: ReadonlyArray<T>,
  items: ReadonlyArray<Pick<NukoNeedsYouItem<T>, "bot">>,
): ReadonlyArray<T> {
  const waiting = new Set(items.map((item) => keyOf(item.bot)));
  return bots.filter((bot) => waiting.has(keyOf(bot)));
}

/** What the header says under "Needs you". */
export type DeskSubline =
  | { readonly kind: "empty" }
  | { readonly kind: "count"; readonly things: number; readonly bots: number };

export function deskSubline<T extends EnvironmentThreadShell>(
  queue: ReadonlyArray<Pick<DeskItem<T>, "bot">>,
): DeskSubline {
  if (queue.length === 0) return { kind: "empty" };
  return {
    kind: "count",
    things: queue.length,
    bots: new Set(queue.map((item) => keyOf(item.bot))).size,
  };
}

/** One running thread under "Moving now". */
export interface DeskMovingRow<T> {
  readonly key: string;
  readonly bot: T;
  readonly title: string;
  readonly thread: ScopedThreadRef;
  /** The environment whose clock the elapsed time counts on. */
  readonly clockEnvironmentId: EnvironmentId;
  readonly machine: string | undefined;
  readonly startedAt: string | null;
  /** The Bot's own run says what it is doing now. */
  readonly step: string | null;
  readonly stalled: boolean;
}

/**
 * A machine's short name: the host before its domain, without the "-nuko-…" suffix a provisioned
 * box carries ("instabox-nuko-7f3a" is "instabox", "hermes-home.tail1.ts.net" is "hermes-home").
 */
export function deskShortMachine(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const host = label.trim().split(".")[0] ?? "";
  const short = host.split(/-nuko(?:-|$)/i)[0] ?? "";
  return short === "" ? label : short;
}

/** What a Moving now row says it is doing: stalled, the Bot's current step, or nothing to add. */
export type DeskMovingDoing =
  | { readonly kind: "stalled" }
  | { readonly kind: "step"; readonly text: string }
  | null;

export function deskMovingDoing(
  row: Pick<DeskMovingRow<unknown>, "stalled" | "step">,
): DeskMovingDoing {
  if (row.stalled) return { kind: "stalled" };
  if (row.step !== null) return { kind: "step", text: row.step };
  return null;
}

const startedMs = (row: Pick<DeskMovingRow<unknown>, "startedAt">) => {
  const ms = row.startedAt === null ? Number.NaN : Date.parse(row.startedAt);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
};

/**
 * Everything at work for the Bots: each Bot's own run, its working workers, and the running open
 * work it reports from other machines. A thread this client holds a shell for is read from the
 * shell, never from the Bot's open work, and keeps the open work's stalled mark. Most recently
 * started first.
 */
export function buildMovingNow<T extends EnvironmentThreadShell>(input: {
  readonly groups: BotGroups<T>;
  /** Every thread shell this client holds, by scoped thread key. */
  readonly shellByKey: ReadonlyMap<string, T>;
  readonly machineById: ReadonlyMap<EnvironmentId, string>;
}): ReadonlyArray<DeskMovingRow<T>> {
  const rows = new Map<string, DeskMovingRow<T>>();
  const stalledKeys = new Set(
    input.groups.bots.flatMap((bot) =>
      (bot.botConfig?.openWork ?? [])
        .filter((work) => work.state === "running" && work.stalled === true)
        .map((work) =>
          scopedThreadKey(scopeThreadRef(work.environmentId ?? bot.environmentId, work.threadId)),
        ),
    ),
  );
  const fromShell = (bot: T, thread: T, step: string | null) => {
    const key = keyOf(thread);
    if (rows.has(key)) return;
    rows.set(key, {
      key,
      bot,
      title: thread.title,
      thread: scopeThreadRef(thread.environmentId, thread.id),
      clockEnvironmentId: thread.environmentId,
      machine: deskShortMachine(input.machineById.get(thread.environmentId)),
      startedAt: resolveThreadWorkingStartedAt(thread),
      step,
      stalled: stalledKeys.has(key),
    });
  };
  for (const bot of input.groups.bots) {
    if (threadRuntimeIsActive(bot.runtime)) fromShell(bot, bot, botProgressLine(bot));
    // The board keeps a worker whose question waits on its Bot "working"; only a run moves.
    for (const worker of botWorkersBoard(input.groups, keyOf(bot)).working) {
      if (threadRuntimeIsActive(worker.runtime)) fromShell(bot, worker, null);
    }
  }
  for (const bot of input.groups.bots) {
    for (const work of bot.botConfig?.openWork ?? []) {
      if (work.state !== "running") continue;
      const environmentId = work.environmentId ?? bot.environmentId;
      const thread = scopeThreadRef(environmentId, work.threadId);
      const key = scopedThreadKey(thread);
      if (rows.has(key)) continue;
      // A worker on another machine is not on its Bot's board; once its shell loads, read it.
      const shell = input.shellByKey.get(key);
      if (shell !== undefined) {
        if (threadRuntimeIsActive(shell.runtime)) fromShell(bot, shell, null);
        continue;
      }
      rows.set(key, {
        key,
        bot,
        title: work.title,
        thread,
        clockEnvironmentId: bot.environmentId,
        machine: deskShortMachine(work.machine ?? input.machineById.get(environmentId)),
        startedAt: work.startedAt,
        step: null,
        stalled: work.stalled === true,
      });
    }
  }
  return [...rows.values()].toSorted((left, right) => startedMs(right) - startedMs(left));
}

/**
 * How to open a thread from the Desk: directly when this client is connected to its environment,
 * else read through the Bot's environment on the linked-thread page.
 */
export type DeskThreadTarget =
  | { readonly kind: "local"; readonly thread: ScopedThreadRef }
  | {
      readonly kind: "linked";
      readonly viaEnvironmentId: EnvironmentId;
      readonly thread: ScopedThreadRef;
    };

export function deskThreadTarget(
  thread: ScopedThreadRef,
  viaEnvironmentId: EnvironmentId,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
): DeskThreadTarget {
  return thread.environmentId === viaEnvironmentId ||
    connectedEnvironmentIds.has(thread.environmentId)
    ? { kind: "local", thread }
    : { kind: "linked", viaEnvironmentId, thread };
}

/** The index opens the Desk for anyone with a Bot; everyone else keeps the draft landing. */
export function indexOpensDesk(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "botConfig" | "lineage" | "archivedAt">>,
): boolean {
  return threads.some((thread) => thread.archivedAt === null && nukoIsBot(thread));
}

type ReplyOwner = "human" | "peer" | "other";

/**
 * The full message a Bot's preview was cut from: the latest human-facing one (a reply in a run a
 * person started, or a `send_to_user` message; mirrors messagedKind.ts on the server) whose own
 * preview is exactly `preview`. Null when none is, rather than a guess.
 */
export function deskPreviewMessage(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  preview: string | undefined,
): string | null {
  if (preview === undefined) return null;
  const ordered = turnItems.every((item) => typeof item.ordinal === "number")
    ? turnItems.toSorted((left, right) => left.ordinal - right.ordinal)
    : turnItems;
  // The server decides who a reply answers within each run.
  let owner: ReplyOwner | undefined;
  let run: string | null = null;
  let found: string | null = null;
  const consider = (text: string) => {
    if (text.trim() !== "" && nukoBotMessagePreview(text) === preview) found = text;
  };
  for (const item of ordered) {
    if (item.runId !== null && item.runId !== run) {
      run = item.runId;
      owner = undefined;
    }
    if (item.type === "user_message") {
      if (item.status !== "completed") continue;
      const message = {
        id: item.messageId,
        createdBy: item.createdBy ?? "user",
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
      };
      const next: ReplyOwner = isBotPeerMessage(message)
        ? "peer"
        : isBotChatMessage(message)
          ? "human"
          : "other";
      if (next !== "other" || owner === undefined) owner = next;
    } else if (
      item.type === "user_input_request" &&
      item.questionAnswer !== undefined &&
      item.responseMode !== "message"
    ) {
      owner = "human";
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      const id = String(item.id);
      if (
        id.startsWith("turn-item:message:nuko-bot-reply:") ||
        id.startsWith("turn-item:message:nuko-bot-reply%3A")
      ) {
        owner = "peer";
      } else if (owner === undefined) owner = "other";
    } else if (item.type === "assistant_message") {
      if (
        owner === "human" &&
        item.status === "completed" &&
        item.streaming !== true &&
        (item.phase === undefined || item.phase === "final_answer") &&
        item.delivery !== "async" &&
        item.textOmitted !== true
      ) {
        consider(item.text);
      }
    } else if (item.type === "dynamic_tool" && item.status === "completed") {
      const sent = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
      if (sent !== undefined) consider(sent);
    }
  }
  return found;
}
