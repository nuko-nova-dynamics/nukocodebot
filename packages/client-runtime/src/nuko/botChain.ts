import {
  applyNukoBotChainUpdate,
  type NukoBotChainUpdate,
  type NukoBotTreeEntry,
  nukoReportsTo,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { type UpdateThreadMetadataInput, updateThreadMetadata } from "../operations/commands.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { NukoRoutineApproval } from "./routines.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  type AtomCommandConcurrency,
  type AtomCommandScheduler,
  createEnvironmentCommand,
} from "../state/runtime.ts";
import type { createOptimisticThreadLifecycle } from "../state/threadLifecycle.ts";
import { type BotGroups, botWorkersBoard } from "../state/threadGrouping.ts";

type ChainThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "botConfig">;

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * Bots in tree order by reporting chain: each Bot, then those who report to it, top-level Bots in
 * the order given. A chain never leaves its server, so a Bot's manager is found on its own
 * machine. With no chief and no reporting links the order is exactly the one given.
 */
export function nukoBotTreeOf<T extends ChainThread>(
  bots: ReadonlyArray<T>,
): ReadonlyArray<NukoBotTreeEntry<T>> {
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
  readonly kind: "approval" | "question" | "guest" | "message" | "routine";
  /** The routine that waits, for `routine`. */
  readonly routine?: { readonly title: string };
  /** When the request or message arrived; the thread's last change when the shell has no time. */
  readonly since: string;
}

type WaitingThread = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "updatedAt"
> & { readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> };

const requestTime = (thread: WaitingThread) => {
  const request = thread.source?.pendingRuntimeRequest;
  return request == null ? thread.updatedAt : DateTime.formatIso(request.createdAt);
};

/** What a thread waits on the user for, if anything. A worker's own questions are its Bot's. */
function waitingOn(
  thread: WaitingThread,
  asWorker: boolean,
): Pick<NukoNeedsYouItem<unknown>, "kind" | "since"> | null {
  if (thread.hasPendingApprovals) return { kind: "approval", since: requestTime(thread) };
  if (thread.hasPendingUserInput && !asWorker)
    return { kind: "question", since: requestTime(thread) };
  if (thread.pendingSubagentRequest != null) {
    return {
      kind: thread.pendingSubagentRequest === "approval" ? "approval" : "question",
      since: thread.updatedAt,
    };
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return { kind: "guest", since: thread.updatedAt };
  return null;
}

/** A message the Bot sent that the user has not read; a Bot never opened has read nothing. */
function nukoUnreadBotMessage(
  bot: Pick<EnvironmentThreadShell, "botConfig" | "lastVisitedAt">,
): string | null {
  const messagedAt = bot.botConfig?.messagedAt;
  if (messagedAt === undefined || Number.isNaN(Date.parse(messagedAt))) return null;
  if (!bot.lastVisitedAt) return messagedAt;
  const visitedAt = Date.parse(bot.lastVisitedAt);
  return Number.isNaN(visitedAt) || Date.parse(messagedAt) > visitedAt ? messagedAt : null;
}

/**
 * What waits on the user across every Bot, newest first: approvals, questions and guest messages
 * of a Bot and its workers, and a message from the Bot they have not read. A Bot speaks from a
 * private turn only when it matters, so that is where its questions arrive.
 */
export function nukoNeedsYou<T extends EnvironmentThreadShell>(
  groups: BotGroups<T>,
  routineApprovals: ReadonlyArray<NukoRoutineApproval> = [],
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
      routine: { title: approval.title },
      since: approval.requestedAt,
    });
  }
  for (const bot of groups.bots) {
    const key = keyOf(bot);
    const own = waitingOn(bot, false);
    const unread = own === null ? nukoUnreadBotMessage(bot) : null;
    if (own !== null) items.push({ key, bot, worker: null, ...own });
    else if (unread !== null)
      items.push({ key, bot, worker: null, kind: "message", since: unread });
    for (const worker of botWorkersBoard(groups, key).needsYou) {
      const waiting = waitingOn(worker, true);
      if (waiting !== null) items.push({ key: keyOf(worker), bot, worker, ...waiting });
    }
  }
  return items.sort((left, right) => right.since.localeCompare(left.since));
}

type OptimisticLifecycle = ReturnType<typeof createOptimisticThreadLifecycle>;

/** Sets a Bot's title, whom it reports to, or whether it is the chief. */
export function nukoThreadCommands<R, ER>(input: {
  readonly runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | SecureRandom.SecureRandom | R,
    ER
  >;
  readonly scheduler: AtomCommandScheduler;
  readonly concurrency: AtomCommandConcurrency<{
    readonly environmentId: string;
    readonly input: { readonly threadId: string };
  }>;
  readonly optimistic: OptimisticLifecycle;
}) {
  const setNukoBotChain = createEnvironmentCommand(input.runtime, {
    label: "environment-data:commands:thread:set-nuko-bot-chain",
    execute: (command: UpdateThreadMetadataInput & { readonly nukoBotChain: NukoBotChainUpdate }) =>
      updateThreadMetadata(command),
    scheduler: input.scheduler,
    concurrency: input.concurrency,
  });
  return {
    setNukoBotChain: input.optimistic.wrap(setNukoBotChain, (thread, command) => ({
      ...thread,
      botConfig:
        thread.botConfig == null
          ? thread.botConfig
          : applyNukoBotChainUpdate(thread.botConfig, command.nukoBotChain),
    })),
  };
}
