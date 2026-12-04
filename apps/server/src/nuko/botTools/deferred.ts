import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type NukoBotProject,
  type NukoBotTools,
  type NukoBotToolSource,
  type NukoBotToolsChange,
  nukoBotToolsAfter,
  nukoBotToolsRefusal,
  nukoSameProject,
  nukoSameToolRef,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { NUKO_TOOLS_CHANGE_REFUSED, NUKO_TOOLS_HOME_CHANGED, nukoSameTools } from "../botHome.ts";
import { nukoHomeSkillClash } from "./resolve.ts";
import { NukoBotToolsService } from "./tag.ts";

/** Names to add to or remove from a Bot's tools, waiting to be saved. */
export interface NukoQueuedToolChange {
  readonly change: NukoBotToolsChange;
  /** The Bot whose t3_bot_tools_update asked for it, told if it is refused after that returns. */
  readonly requestedBy: ThreadId;
  /** An add's names as given, before they were placed where this machine has them. */
  readonly given?: NukoBotTools | undefined;
  /** While the call that asked waits for its own save, which returns a refusal itself. */
  waiting: boolean;
  /** Set once the save refused it for good: why. */
  refused?: string;
}

/** A waiting change refused after the call that asked for it returned. */
export interface NukoToolsRefusal {
  /** The Bot whose tools it would have changed. */
  readonly threadId: ThreadId;
  readonly requestedBy: ThreadId;
  readonly change: NukoBotToolsChange;
  readonly refused: string;
}

type Dispatch<E> = (
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
) => Effect.Effect<unknown, E>;

/** Why the save refused the names for good; undefined when the Bot is busy or the save failed. */
const refusedForGood = (error: unknown) => {
  const cause =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return typeof cause === "string" && cause.startsWith(NUKO_TOOLS_CHANGE_REFUSED)
    ? cause.slice(NUKO_TOOLS_CHANGE_REFUSED.length)
    : undefined;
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
  return { ...side("add"), ...side("remove"), ...(whenHome === undefined ? {} : { whenHome }) };
};

/** The Bot as saved now: its tools and home project. */
export interface NukoToolsSaveBot {
  readonly tools: NukoBotTools | undefined;
  readonly home: NukoBotProject | undefined;
}

/** What a save needs from its caller. */
export interface NukoToolsSaveTarget<E> {
  readonly dispatch: Dispatch<E>;
  /** The Bot now; null when it is gone, undefined when it can't be read. */
  readonly read: Effect.Effect<NukoToolsSaveBot | null | undefined>;
  /** The skills a home project gives the Bot by itself; none when they can't be read here. */
  readonly homeSkills: (home: NukoBotProject) => Effect.Effect<ReadonlyArray<string>>;
  /** Sends a refusal to the Bot that asked, once its call has returned. */
  readonly tell: (refusal: NukoToolsRefusal) => Effect.Effect<void>;
  /** An add's names placed again for the Bot's home: the change they make now, or why not. */
  readonly place?: (
    given: NukoBotTools,
    home: NukoBotProject | undefined,
  ) => Effect.Effect<NukoBotToolsChange | string>;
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
const PLACED_ELSEWHERE =
  "Where these names are on this machine changed while the change waited for the Bot's turn to end, so it was not saved. Check them and add them again.";

const sameChange = (left: NukoBotToolsChange, right: NukoBotToolsChange) =>
  nukoSameTools(left.add, right.add) &&
  nukoSameTools(left.remove, right.remove) &&
  (left.whenHome == null || right.whenHome == null
    ? left.whenHome === right.whenHome
    : nukoSameProject(left.whenHome, right.whenHome));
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
  /** Takes `items` off the queue; refused ones whose call already returned go in `untold`. */
  const done = (
    threadId: ThreadId,
    items: ReadonlyArray<NukoQueuedToolChange>,
    refused?: string,
    untold?: Array<NukoToolsRefusal>,
  ) => {
    for (const item of items) {
      if (refused === undefined) continue;
      item.refused = refused;
      if (!item.waiting)
        untold?.push({ threadId, requestedBy: item.requestedBy, change: item.change, refused });
    }
    const left = queued(threadId).filter((other) => !items.includes(other));
    if (left.length === 0) queues.delete(threadId);
    else queues.set(threadId, left);
  };
  const add = (
    threadId: string,
    change: NukoBotToolsChange,
    requestedBy: ThreadId,
    asked: { readonly given?: NukoBotTools } = {},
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
    const send = Effect.fn("Nuko.sendToolChange")(function* (change: NukoBotToolsChange) {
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
      if (error === undefined) return undefined;
      yield* Effect.logInfo("A Bot's tool change was not saved.", {
        threadId,
        error: error.cause,
      });
      return refusedForGood(error.cause) ?? null;
    });
    const untold: Array<NukoToolsRefusal> = [];
    const run = Effect.gen(function* () {
      let tries = 0;
      for (let items = queued(threadId); items.length > 0; items = queued(threadId)) {
        const bot = yield* target.read;
        // Unreadable now: the next turn end tries again.
        if (bot === undefined) return;
        if (bot === null) return done(threadId, items, GONE(threadId), untold);
        const homeSkills = bot.home === undefined ? [] : yield* target.homeSkills(bot.home);
        let current = bot.tools;
        const accepted: Array<NukoQueuedToolChange> = [];
        for (const item of items) {
          let refusal = changeRefusal(item.change, current, bot, homeSkills);
          // Its call placed the names a moment ago; one that waited is placed again, so a name is
          // never saved from, or taken off, a source that has changed since.
          if (refusal === null && !item.waiting && item.given !== undefined && target.place) {
            const now = yield* target.place(item.given, bot.home);
            if (typeof now === "string") refusal = now;
            else if (!sameChange(now, item.change)) refusal = PLACED_ELSEWHERE;
          }
          if (refusal !== null) {
            done(threadId, [item], refusal, untold);
            continue;
          }
          current = nukoBotToolsAfter(current, item.change);
          accepted.push(item);
        }
        if (accepted.length === 0) continue;
        const combined = nukoCombineToolChanges(accepted.map((item) => item.change));
        // Each accepted whenHome matched the home read here, so the one it carries does too.
        const failed = yield* send(combined);
        if (failed === undefined) {
          done(threadId, accepted);
          tries = 0;
        } else if (failed === null) {
          // Busy, or a failure another try may pass: it waits for the Bot's next turn end.
          if ((yield* target.read) === null)
            done(threadId, queued(threadId), GONE(threadId), untold);
          return;
        } else if ((tries += 1) >= SAVE_TRIES) {
          done(threadId, accepted, failed, untold);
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
     * Queues `change` for `threadId`, asked for by `requestedBy`, and saves what waits. Returns why
     * it was refused, if it was by then; a later refusal is sent to `requestedBy` through `tell`.
     */
    request: Effect.fn("Nuko.requestToolChange")(function* <E>(
      threadId: ThreadId,
      change: NukoBotToolsChange,
      requestedBy: ThreadId,
      asked: { readonly given?: NukoBotTools },
      target: NukoToolsSaveTarget<E>,
    ) {
      const item = add(threadId, change, requestedBy, asked, true);
      // Once the call stops waiting, a refusal is no longer its to return.
      const handOff = Effect.sync(() => {
        item.waiting = false;
        return item.refused;
      });
      yield* save(threadId, target).pipe(
        Effect.onInterrupt(() =>
          handOff.pipe(
            Effect.flatMap((refused) =>
              refused === undefined
                ? Effect.void
                : target.tell({ threadId, requestedBy, change, refused }),
            ),
          ),
        ),
      );
      return { item, refused: yield* handOff };
    }),
  };
};

const fromName = (from: NukoBotToolSource) =>
  from.kind === "project" ? `project ${from.project.projectId}` : from.kind;

/** A change's names as t3_bot_tools_update takes them, for the Bot to say or try again. */
const describeChange = (change: NukoBotToolsChange) => {
  const names = (verb: string, tools: NukoBotTools | undefined) =>
    [
      ...(tools?.skills ?? []).map((ref) => `skill ${ref.name} from ${fromName(ref.from)}`),
      ...(tools?.mcpServers ?? []).map(
        (ref) => `MCP server ${ref.name} from ${fromName(ref.from)}`,
      ),
      ...(tools?.secrets ?? []).map((name) => `secret ${name}`),
    ].map((name) => `${verb} ${name}`);
  return [...names("add", change.add), ...names("remove", change.remove)].join("; ");
};

/**
 * Sends a waiting change's refusal to the Bot that asked, as a system notice queued in its thread
 * the way a Bot is woken: its call said the change would apply, so nothing else tells it.
 */
export const nukoToolsRefusalTeller =
  (threads: Pick<ThreadManagementService["Service"], "getThreadShell" | "sendToThread">) =>
  (refusal: NukoToolsRefusal): Effect.Effect<void> =>
    Effect.gen(function* () {
      const asker = yield* threads.getThreadShell(refusal.requestedBy);
      if (asker === null || asker.deletedAt !== null) return;
      const own = refusal.threadId === refusal.requestedBy;
      const bot = own
        ? asker
        : yield* threads.getThreadShell(refusal.threadId).pipe(Effect.orElseSucceed(() => null));
      const name = bot?.title ?? "a Bot";
      const unique = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      yield* threads
        .sendToThread({
          projectId: asker.projectId,
          commandId: CommandId.make(`nuko-tools-refused:${unique}`),
          threadId: refusal.requestedBy,
          messageId: MessageId.make(`nuko-tools-refused:${unique}`),
          text: [
            "[Tool change not saved]",
            `Your change to ${own ? "your own skills and tools" : `the skills and tools of ${name} (botThreadId ${refusal.threadId})`} waited until ${own ? "your" : "its"} turn ended, and was then not saved: ${refusal.refused}`,
            `It was: ${describeChange(refusal.change)}.`,
            "Tell Julio what was not saved and why.",
          ].join("\n"),
          notification: {
            source: { kind: "system" },
            outcome: "failed",
            summary: `A tool change for ${name} was not saved`,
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
        Effect.logWarning("A Bot was not told its waiting tool change was refused.", {
          refusal,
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
