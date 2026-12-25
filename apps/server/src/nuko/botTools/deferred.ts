import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type NukoBotProject, nukoSameProject } from "@t3tools/contracts/nuko/botProjects";
import {
  type NukoBotTools,
  type NukoBotToolSource,
  type NukoBotToolsChange,
  nukoBotToolsAfter,
  nukoBotToolsEmpty,
  nukoBotToolsRefusal,
  nukoSameToolRef,
} from "@t3tools/contracts/nuko/botTools";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  NUKO_TOOLS_BOT_BUSY_PREFIX,
  NUKO_TOOLS_CHANGE_REFUSED,
  NUKO_TOOLS_HOME_CHANGED,
  nukoSameTools,
} from "../botHome.ts";
import type { ReadOutcome } from "../readOutcome.ts";
import type { NukoPlacedAdd } from "./place.ts";
import { nukoHomeSkillClash } from "./resolve.ts";
import { NukoBotToolsService } from "./tag.ts";
import { ownerWords } from "../owner.ts";

/** Names to add to or remove from a Bot's tools, waiting to be saved. */
export interface NukoQueuedToolChange {
  /** The change its call showed. An add's own change is decided again from `given` when saved. */
  readonly change: NukoBotToolsChange;
  /** The Bot whose t3_bot_tools_update asked for it, told when it saves otherwise after that returns. */
  readonly requestedBy: ThreadId;
  /** An add's names as given, placed where this machine has them when the change saves. */
  readonly given?: NukoBotTools | undefined;
  /** The names its call showed as found nowhere. */
  readonly nowhere?: NukoBotTools | undefined;
  /** While the call that asked waits for its own save, which returns what happened itself. */
  waiting: boolean;
  /** Set once the save refused it for good: why. */
  refused?: string;
  /** Set when it saved: the add as placed then. */
  saved?: NukoPlacedAdd;
}

/** A waiting change that, after the call that asked for it returned, was refused or saved otherwise. */
export interface NukoToolsNotice {
  /** The Bot whose tools it changes. */
  readonly threadId: ThreadId;
  readonly requestedBy: ThreadId;
  /** What its call showed. */
  readonly change: NukoBotToolsChange;
  readonly outcome:
    | { readonly refused: string }
    | { readonly saved: NukoBotToolsChange; readonly nowhere: NukoBotTools };
}

type Dispatch<E> = (
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
) => Effect.Effect<unknown, E>;

const errorText = (error: unknown): string | undefined => {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return undefined;
  if ("cause" in error && typeof error.cause === "string") return error.cause;
  if ("detail" in error && typeof error.detail === "string") return error.detail;
  if ("message" in error && typeof error.message === "string") return error.message;
  return undefined;
};

type SendOutcome =
  | { readonly kind: "ok" }
  | { readonly kind: "busy" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "transient" };

/** Classifies a save failure: busy waits for turn end, permanent refusal drops/retries, transient fails instead of stranding. */
const classifySendError = (error: unknown): Exclude<SendOutcome, { readonly kind: "ok" }> => {
  const text = errorText(error);
  if (text !== undefined && text.startsWith(NUKO_TOOLS_CHANGE_REFUSED))
    return { kind: "refused", reason: text.slice(NUKO_TOOLS_CHANGE_REFUSED.length) };
  if (text !== undefined && text.startsWith(NUKO_TOOLS_BOT_BUSY_PREFIX)) return { kind: "busy" };
  return { kind: "transient" };
};

/** `saved` with `changes` applied in order, as the Bot's tools will be. */
export const nukoToolsWithQueued = (
  saved: NukoBotTools | undefined,
  changes: ReadonlyArray<NukoQueuedToolChange>,
): NukoBotTools =>
  changes.reduce((tools, item) => nukoBotToolsAfter(tools, item.change), saved ?? {});

const combineNames = <T>(
  same: (left: T, right: T) => boolean,
  changes: ReadonlyArray<{
    readonly add?: ReadonlyArray<T> | undefined;
    readonly remove?: ReadonlyArray<T> | undefined;
  }>,
) => {
  const remove: Array<T> = [];
  let add: Array<T> = [];
  for (const change of changes) {
    for (const name of change.remove ?? []) {
      if (!remove.some((listed) => same(listed, name))) remove.push(name);
      add = add.filter((listed) => !same(listed, name));
    }
    for (const name of change.add ?? [])
      if (!add.some((listed) => same(listed, name))) add.push(name);
  }
  return { add, remove };
};

/**
 * One change with the effect of `changes` applied in order: each name ends as the last change to
 * name it left it. Saved as one command, so no turn can start between two of them.
 */
export const nukoCombineToolChanges = (
  changes: ReadonlyArray<NukoBotToolsChange>,
): NukoBotToolsChange => {
  const skills = combineNames(
    nukoSameToolRef,
    changes.map((change) => ({ add: change.add?.skills, remove: change.remove?.skills })),
  );
  const mcpServers = combineNames(
    nukoSameToolRef,
    changes.map((change) => ({ add: change.add?.mcpServers, remove: change.remove?.mcpServers })),
  );
  const secrets = combineNames(
    (left: string, right: string) => left === right,
    changes.map((change) => ({ add: change.add?.secrets, remove: change.remove?.secrets })),
  );
  const side = (which: "add" | "remove") => {
    const tools: NukoBotTools = {
      ...(skills[which].length === 0 ? {} : { skills: skills[which] }),
      ...(mcpServers[which].length === 0 ? {} : { mcpServers: mcpServers[which] }),
      ...(secrets[which].length === 0 ? {} : { secrets: secrets[which] }),
    };
    return Object.keys(tools).length === 0 ? {} : { [which]: tools };
  };
  const whenHome = changes.find((change) => change.whenHome !== undefined)?.whenHome;
  const requestedBy = [...new Set(changes.flatMap((change) => change.requestedBy ?? []))];
  return {
    ...side("add"),
    ...side("remove"),
    ...(whenHome === undefined ? {} : { whenHome }),
    ...(requestedBy.length === 0 ? {} : { requestedBy }),
  };
};

/** The Bot as saved now: its tools and home project. */
export interface NukoToolsSaveBot {
  readonly tools: NukoBotTools | undefined;
  readonly home: NukoBotProject | undefined;
}

/** What a save needs from its caller. */
export interface NukoToolsSaveTarget<E> {
  readonly dispatch: Dispatch<E>;
  readonly read: Effect.Effect<ReadOutcome<NukoToolsSaveBot>>;
  /** The skills a home project gives the Bot by itself; none when they can't be read here. */
  readonly homeSkills: (home: NukoBotProject) => Effect.Effect<ReadonlyArray<string>>;
  /** Tells the Bot that asked, once its call has returned, that its change went otherwise. */
  readonly tell: (notice: NukoToolsNotice) => Effect.Effect<void>;
  /** An add's names placed for the Bot's home and staged tools as things are now, or why they can't be. */
  readonly place?: (
    given: NukoBotTools,
    home: NukoBotProject | undefined,
    saved: NukoBotTools | undefined,
  ) => Effect.Effect<NukoPlacedAdd | string>;
  /** Whether a manager that asked for a queued change still has this Bot reporting to it. */
  readonly canChange?: (requestedBy: ThreadId) => Effect.Effect<boolean>;
}

/**
 * The skills a home project on this server gives its Bot, read through the tools service when
 * this server has one. Without it, the orchestrator's own check still refuses a clash.
 */
export const nukoHomeSkillsHere = Effect.fn("Nuko.homeSkillsHere")(function* (
  environmentId: EnvironmentId | undefined,
) {
  const service = yield* Effect.serviceOption(NukoBotToolsService);
  return (home: NukoBotProject): Effect.Effect<ReadonlyArray<string>> =>
    Option.isNone(service) || (environmentId !== undefined && home.environmentId !== environmentId)
      ? Effect.succeed([])
      : service.value.projectTools(home.projectId).pipe(
          Effect.map((tools) => tools.skills),
          Effect.orElseSucceed(() => []),
        );
});

/** Why `change` can't apply on top of `current`, with the same checks the orchestrator makes. */
const changeRefusal = (
  change: NukoBotToolsChange,
  current: NukoBotTools | undefined,
  bot: NukoToolsSaveBot,
  homeSkills: ReadonlyArray<string>,
) => {
  const { whenHome } = change;
  if (
    whenHome !== undefined &&
    (whenHome === null
      ? bot.home !== undefined
      : bot.home === undefined || !nukoSameProject(bot.home, whenHome))
  )
    return NUKO_TOOLS_HOME_CHANGED;
  const after = nukoBotToolsAfter(current, change);
  return nukoBotToolsRefusal(after) ?? nukoHomeSkillClash(homeSkills, bot.tools, after);
};

const GONE = (threadId: string) => `Bot ${threadId} no longer exists.`;
const LOST_ACCESS = (threadId: string, requestedBy: string) =>
  `Bot ${threadId} no longer reports to ${requestedBy}, so its tool change was not saved.`;
const SAVE_UNAVAILABLE = "Nuko could not save the Bot's tools right now. Try again.";

const sameNames = (left: NukoBotTools | undefined, right: NukoBotTools | undefined) =>
  nukoSameTools(
    nukoBotToolsEmpty(left) ? undefined : left,
    nukoBotToolsEmpty(right) ? undefined : right,
  );
const sameChange = (left: NukoBotToolsChange, right: NukoBotToolsChange) =>
  sameNames(left.add, right.add) &&
  sameNames(left.remove, right.remove) &&
  (left.whenHome == null || right.whenHome == null
    ? left.whenHome === right.whenHome
    : nukoSameProject(left.whenHome, right.whenHome));
/** What the Bot that asked must hear about `item`: a refusal, or a save unlike its call showed. */
const noticeOf = (threadId: ThreadId, item: NukoQueuedToolChange): NukoToolsNotice | undefined => {
  const { refused, saved } = item;
  const outcome =
    refused !== undefined
      ? { refused }
      : saved !== undefined &&
          !(sameChange(saved.change, item.change) && sameNames(saved.nowhere, item.nowhere))
        ? { saved: saved.change, nowhere: saved.nowhere }
        : undefined;
  return outcome === undefined
    ? undefined
    : { threadId, requestedBy: item.requestedBy, change: item.change, outcome };
};

/** Tries of one batch the orchestrator refuses although it passed here: the Bot kept changing. */
const SAVE_TRIES = 3;

const make = () => {
  const queues = new Map<string, Array<NukoQueuedToolChange>>();
  // One save at a time per Bot, so two callers never send the same change twice. Kept per Bot
  // that ever changed its tools: a waiter must find the lock the current saver holds.
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (threadId: string) => {
    const existing = locks.get(threadId);
    if (existing !== undefined) return existing;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(threadId, lock);
    return lock;
  };
  const queued = (threadId: string): ReadonlyArray<NukoQueuedToolChange> =>
    queues.get(threadId) ?? [];
  /**
   * Takes `items` off the queue. Those refused, or saved otherwise than their call showed, go in
   * `untold` when that call has already returned.
   */
  const done = (
    threadId: ThreadId,
    items: ReadonlyArray<NukoQueuedToolChange>,
    refused?: string,
    untold?: Array<NukoToolsNotice>,
  ) => {
    for (const item of items) {
      if (refused !== undefined) item.refused = refused;
      if (!item.waiting) {
        const notice = noticeOf(threadId, item);
        if (notice !== undefined) untold?.push(notice);
      }
    }
    const left = queued(threadId).filter((other) => !items.includes(other));
    if (left.length === 0) queues.delete(threadId);
    else queues.set(threadId, left);
  };
  const add = (
    threadId: string,
    change: NukoBotToolsChange,
    requestedBy: ThreadId,
    asked: { readonly given?: NukoBotTools; readonly nowhere?: NukoBotTools } = {},
    waiting = false,
  ): NukoQueuedToolChange => {
    const item: NukoQueuedToolChange = { change, requestedBy, waiting, ...asked };
    queues.set(threadId, [...queued(threadId), item]);
    return item;
  };
  /**
   * Checks each waiting change against the Bot as saved now and sends those that pass as one
   * command, so no turn opens with half of them. A change stays queued until saved or refused,
   * so a turn that ends between a caller's queueing and its save still finds it.
   */
  const save = Effect.fn("Nuko.saveQueuedTools")(function* <E>(
    threadId: ThreadId,
    target: NukoToolsSaveTarget<E>,
  ) {
    const send = Effect.fn("Nuko.sendToolChange")(function* (
      change: NukoBotToolsChange,
    ): Effect.fn.Return<SendOutcome> {
      // A refused command id stays refused, so each try gets its own.
      const unique = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      const error = yield* target
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`nuko-tools:${threadId}:${unique}`),
          threadId,
          nukoBotChain: { toolsChange: change },
        })
        .pipe(
          Effect.as(undefined),
          Effect.catch((cause) => Effect.succeed({ cause })),
        );
      if (error === undefined) return { kind: "ok" };
      yield* Effect.logInfo("A Bot's tool change was not saved.", {
        threadId,
        error: error.cause,
      });
      return classifySendError(error.cause);
    });
    const untold: Array<NukoToolsNotice> = [];
    const run = Effect.gen(function* () {
      let tries = 0;
      for (let items = queued(threadId); items.length > 0; items = queued(threadId)) {
        const readBot = yield* target.read;
        if (readBot._tag === "unreadable") {
          if ((tries += 1) >= SAVE_TRIES) {
            done(threadId, items, SAVE_UNAVAILABLE, untold);
            return;
          }
          continue;
        }
        if (readBot._tag === "absent") return done(threadId, items, GONE(threadId), untold);
        const bot = readBot.value;
        const homeSkills = bot.home === undefined ? [] : yield* target.homeSkills(bot.home);
        let current = bot.tools;
        const accepted: Array<{
          readonly item: NukoQueuedToolChange;
          readonly change: NukoBotToolsChange;
          readonly placed: NukoPlacedAdd | undefined;
        }> = [];
        for (const item of items) {
          if (item.requestedBy !== threadId && target.canChange !== undefined) {
            if (!(yield* target.canChange(item.requestedBy))) {
              done(threadId, [item], LOST_ACCESS(threadId, item.requestedBy), untold);
              continue;
            }
          }
          // Where an add's names come from is decided now, from the sources and staged picks as
          // they are, so a name is never saved from, or taken off, a source that changed since its call.
          let change = item.change;
          let placed: NukoPlacedAdd | undefined;
          if (item.given !== undefined && target.place !== undefined) {
            const now = yield* target.place(item.given, bot.home, current);
            if (typeof now === "string") {
              done(threadId, [item], now, untold);
              continue;
            }
            placed = now;
            change = now.change;
          }
          const refusal = changeRefusal(change, current, bot, homeSkills);
          if (refusal !== null) {
            done(threadId, [item], refusal, untold);
            continue;
          }
          current = nukoBotToolsAfter(current, change);
          accepted.push({ item, change, placed });
        }
        if (accepted.length === 0) continue;
        const managers = [
          ...new Set(
            accepted
              .map((one) => one.item.requestedBy)
              .filter((requester) => requester !== threadId),
          ),
        ];
        const combinedBase = nukoCombineToolChanges(accepted.map((one) => one.change));
        const combined: NukoBotToolsChange =
          managers.length === 0 ? combinedBase : { ...combinedBase, requestedBy: managers };
        // Each accepted whenHome matched the home read here, so the one it carries does too.
        const outcome = yield* send(combined);
        const acceptedItems = accepted.map((one) => one.item);
        if (outcome.kind === "ok") {
          for (const one of accepted) if (one.placed !== undefined) one.item.saved = one.placed;
          done(threadId, acceptedItems, undefined, untold);
          tries = 0;
        } else if (outcome.kind === "busy") {
          // The Bot is genuinely in a turn: it waits for the Bot's next turn end.
          if ((yield* target.read)._tag === "absent")
            done(threadId, queued(threadId), GONE(threadId), untold);
          return;
        } else if (outcome.kind === "transient") {
          if ((yield* target.read)._tag === "absent") {
            done(threadId, queued(threadId), GONE(threadId), untold);
            return;
          }
          if ((tries += 1) >= SAVE_TRIES) {
            done(threadId, acceptedItems, SAVE_UNAVAILABLE, untold);
            return;
          }
        } else if ((tries += 1) >= SAVE_TRIES) {
          done(threadId, acceptedItems, outcome.reason, untold);
          tries = 0;
        }
      }
    });
    yield* lockOf(threadId).withPermits(1)(
      run.pipe(
        Effect.ensuring(
          Effect.suspend(() => Effect.forEach(untold, target.tell, { discard: true })),
        ),
        Effect.uninterruptible,
      ),
    );
  });

  return {
    /** The waiting changes, oldest first. A new array each time the queue changes. */
    queued,
    /** Queues a change whose asker already has its answer, so a refusal is sent to it. */
    add,
    save,
    /**
     * Queues `change` for `threadId`, asked for by `requestedBy`, and saves what waits. Returns the
     * item as it stood when the call stopped waiting: refused, saved, or still queued. Anything
     * that happens to it later and differs from what the call showed is sent through `tell`.
     */
    request: Effect.fn("Nuko.requestToolChange")(function* <E>(
      threadId: ThreadId,
      change: NukoBotToolsChange,
      requestedBy: ThreadId,
      asked: { readonly given?: NukoBotTools; readonly nowhere?: NukoBotTools },
      target: NukoToolsSaveTarget<E>,
    ) {
      const item = add(threadId, change, requestedBy, asked, true);
      const handOff = Effect.sync(() => {
        item.waiting = false;
        return { refused: item.refused, saved: item.saved };
      });
      // A stopped call returns nothing, so what already happened is told as a later save's is.
      yield* save(threadId, target).pipe(
        Effect.onInterrupt(() =>
          handOff.pipe(
            Effect.flatMap(() => {
              const notice = noticeOf(threadId, item);
              return notice === undefined ? Effect.void : target.tell(notice);
            }),
          ),
        ),
      );
      return { item, ...(yield* handOff) };
    }),
    /** What the Bot that asked must hear about `item` if its call ends without reporting it. */
    noticeFor: noticeOf,
  };
};

const fromName = (from: NukoBotToolSource) =>
  from.kind === "project" ? `project ${from.project.projectId}` : from.kind;

/** Names as t3_bot_tools_update takes them, for the Bot to say or try again. */
const nameList = (tools: NukoBotTools | undefined) => [
  ...(tools?.skills ?? []).map((ref) => `skill ${ref.name} from ${fromName(ref.from)}`),
  ...(tools?.mcpServers ?? []).map((ref) => `MCP server ${ref.name} from ${fromName(ref.from)}`),
  ...(tools?.secrets ?? []).map((name) => `secret ${name}`),
];
const describeNames = (tools: NukoBotTools | undefined) => nameList(tools).join(", ");
const describeChange = (change: NukoBotToolsChange) =>
  [
    ...nameList(change.add).map((name) => `add ${name}`),
    ...nameList(change.remove).map((name) => `remove ${name}`),
  ].join("; ") || "nothing";

/**
 * Tells the Bot that asked, as a system notice queued in its thread the way a Bot is woken, that
 * its waiting change was refused or saved otherwise: its call said what would apply.
 */
export const nukoToolsRefusalTeller =
  (threads: Pick<ThreadManagementService["Service"], "getThreadShell" | "sendToThread">) =>
  (notice: NukoToolsNotice): Effect.Effect<void> =>
    Effect.gen(function* () {
      const asker = yield* threads.getThreadShell(notice.requestedBy);
      if (asker === null || asker.deletedAt !== null) return;
      const own = notice.threadId === notice.requestedBy;
      const bot = own
        ? asker
        : yield* threads.getThreadShell(notice.threadId).pipe(Effect.orElseSucceed(() => null));
      const name = bot?.title ?? "a Bot";
      const whose = own
        ? "your own skills and tools"
        : `the skills and tools of ${name} (botThreadId ${notice.threadId})`;
      const waited = `Your change to ${whose} waited until ${own ? "your" : "its"} turn ended`;
      const { outcome } = notice;
      const nowhere = "saved" in outcome ? describeNames(outcome.nowhere) : "";
      const lines =
        "refused" in outcome
          ? [
              "[Tool change not saved]",
              `${waited}, and was then not saved: ${outcome.refused}`,
              `It was: ${describeChange(notice.change)}.`,
              `Tell ${ownerWords().name} what was not saved and why.`,
            ]
          : [
              "[Tool change saved differently]",
              `${waited}. Where its names are on this machine changed meanwhile, so it was saved as they are now.`,
              ...(sameNames(outcome.saved.add, notice.change.add) &&
              sameNames(outcome.saved.remove, notice.change.remove)
                ? []
                : [
                    `It saved: ${describeChange(outcome.saved)}. Your call showed: ${describeChange(notice.change)}.`,
                  ]),
              ...(nowhere === ""
                ? []
                : [
                    `Found nowhere on this machine now, so saved as named and shown as missing: ${nowhere}.`,
                  ]),
              `Tell ${ownerWords().name} what changed.`,
            ];
      const unique = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      yield* threads
        .sendToThread({
          projectId: asker.projectId,
          commandId: CommandId.make(`nuko-tools-notice:${unique}`),
          threadId: notice.requestedBy,
          messageId: MessageId.make(`nuko-tools-notice:${unique}`),
          text: lines.join("\n"),
          notification: {
            source: { kind: "system" },
            outcome: "refused" in outcome ? "failed" : "updated",
            summary:
              "refused" in outcome
                ? `A tool change for ${name} was not saved`
                : `A tool change for ${name} was saved differently`,
          },
          attachments: [],
          mode: "queue",
          // The orchestrator shows only agent-created queued messages as notifications.
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          // Raised after the notice is saved, when it started a turn as a notification rather than
          // a user message.
          Effect.catchTags({ ThreadManagementDurableRunProjectionError: () => Effect.void }),
        );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A Bot was not told what happened to its waiting tool change.", {
          notice,
          cause,
        }),
      ),
    );

/**
 * Tool changes waiting for a Bot to have no turn running, by thread id: a session keeps the tools
 * it opened with, so a change is refused while the Bot is in a turn and saved when that turn ends
 * (nuko/botHomeMoves.ts). In memory: a restart ends every session, and a change not yet saved is
 * lost with it.
 */
export const NukoDeferredBotTools = Context.Reference<ReturnType<typeof make>>(
  "t3/nuko/botTools/deferred/NukoDeferredBotTools",
  { defaultValue: make },
);

/** A queue of its own, for a test. */
export const makeNukoDeferredBotTools = make;
