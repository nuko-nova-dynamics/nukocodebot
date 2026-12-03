import {
  CommandId,
  type EnvironmentId,
  type NukoBotProject,
  type NukoBotTools,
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

import { NUKO_TOOLS_CHANGE_REFUSED, NUKO_TOOLS_HOME_CHANGED } from "../botHome.ts";
import { nukoHomeSkillClash } from "./resolve.ts";
import { NukoBotToolsService } from "./tag.ts";

/** Names to add to or remove from a Bot's tools, waiting to be saved. */
export interface NukoQueuedToolChange {
  readonly change: NukoBotToolsChange;
  /** Set once the save refused it for good: why. */
  refused?: string;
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
  const done = (threadId: string, items: ReadonlyArray<NukoQueuedToolChange>, refused?: string) => {
    for (const item of items) if (refused !== undefined) item.refused = refused;
    const left = queued(threadId).filter((other) => !items.includes(other));
    if (left.length === 0) queues.delete(threadId);
    else queues.set(threadId, left);
  };
  return {
    /** The waiting changes, oldest first. A new array each time the queue changes. */
    queued,
    add: (threadId: string, change: NukoBotToolsChange): NukoQueuedToolChange => {
      const item: NukoQueuedToolChange = { change };
      queues.set(threadId, [...queued(threadId), item]);
      return item;
    },
    /**
     * Checks each waiting change against the Bot as saved now and sends those that pass as one
     * command, so no turn opens with half of them. A change stays queued until saved or refused,
     * so a turn that ends between a caller's queueing and its save still finds it.
     */
    save: Effect.fn("Nuko.saveQueuedTools")(function* <E>(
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
      yield* lockOf(threadId).withPermits(1)(
        Effect.gen(function* () {
          let tries = 0;
          for (let items = queued(threadId); items.length > 0; items = queued(threadId)) {
            const bot = yield* target.read;
            // Unreadable now: the next turn end tries again.
            if (bot === undefined) return;
            if (bot === null) return done(threadId, items, GONE(threadId));
            const homeSkills = bot.home === undefined ? [] : yield* target.homeSkills(bot.home);
            let current = bot.tools;
            const accepted: Array<NukoQueuedToolChange> = [];
            for (const item of items) {
              const refusal = changeRefusal(item.change, current, bot, homeSkills);
              if (refusal !== null) {
                done(threadId, [item], refusal);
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
              if ((yield* target.read) === null) done(threadId, queued(threadId), GONE(threadId));
              return;
            } else if ((tries += 1) >= SAVE_TRIES) {
              done(threadId, accepted, failed);
              tries = 0;
            }
          }
        }).pipe(Effect.uninterruptible),
      );
    }),
  };
};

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
