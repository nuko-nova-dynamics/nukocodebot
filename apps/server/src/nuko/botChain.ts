import {
  applyNukoBotChainUpdate,
  type NukoNamedChainBot,
  nukoBotChainRefusal,
  nukoChainOfConfig,
  nukoChief,
  nukoDirectReports,
  nukoReportsTo,
  nukoRestoreRepair,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  CommandId,
  ThreadId,
  type ThreadBotConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as BotService from "../bots/BotService.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

type MetadataUpdate = Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>;
type ThreadCreate = Extract<OrchestrationV2Command, { readonly type: "thread.create" }>;
type Store = ProjectionStore.ProjectionStoreV2["Service"];

/** The live Bots of this server with their configs, oldest first. */
const loadRoster = <E, R>(
  ids: ReadonlyArray<{ readonly threadId: ThreadId; readonly name: string }>,
  configOf: (threadId: ThreadId) => Effect.Effect<ThreadBotConfig | null | undefined, E, R>,
) =>
  Effect.forEach(
    ids,
    ({ threadId, name }) =>
      configOf(threadId).pipe(
        Effect.map((botConfig): NukoNamedChainBot => ({ id: threadId, name, botConfig })),
      ),
    { concurrency: 8 },
  );

const unreadable = () => "The Bots could not be read.";

/** The live Bots with their configs, oldest first. */
const liveRoster = (projectionStore: Store) =>
  projectionStore.listBots().pipe(
    Effect.mapError(unreadable),
    Effect.flatMap((listed) =>
      loadRoster(
        listed.map((bot) => ({ threadId: bot.threadId, name: bot.title })),
        (threadId) =>
          projectionStore.findThread(threadId).pipe(
            Effect.map((found) => found?.botConfig),
            Effect.mapError(unreadable),
          ),
      ),
    ),
  );

/**
 * Refuses a reporting change the chain cannot take: a second chief, a cycle, a Bot that is not
 * live. Fails with the reason, which the orchestrator returns as the command's error.
 */
export const nukoCheckBotChain = Effect.fn("Nuko.checkBotChain")(function* (
  command: MetadataUpdate,
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const update = command.nukoBotChain;
  if (update === undefined) return;
  if (thread.botConfig == null)
    return yield* Effect.fail(`Thread ${command.threadId} is not a Bot.`);
  if (
    command.botMuteChildren !== undefined ||
    command.botAvatar !== undefined ||
    command.botMessagedAt !== undefined
  ) {
    return yield* Effect.fail("Change a Bot's place in the chain on its own.");
  }
  const bots = yield* liveRoster(projectionStore);
  const refusal = nukoBotChainRefusal({ botId: command.threadId, update, bots });
  if (refusal !== null) return yield* Effect.fail(refusal);
});

/** The same check for a Bot created with chain fields: it joins the roster as it is born. */
export const nukoCheckBotCreate = Effect.fn("Nuko.checkBotCreate")(function* (
  command: ThreadCreate,
  projectionStore: Store,
) {
  const update = command.botConfig === undefined ? null : nukoChainOfConfig(command.botConfig);
  if (update === null) return;
  const bots = yield* liveRoster(projectionStore);
  // It joins with no chain fields; the update below is what it asks for.
  const newborn: NukoNamedChainBot = { id: command.threadId, name: command.title, botConfig: {} };
  const refusal = nukoBotChainRefusal({
    botId: command.threadId,
    update,
    bots: [...bots, newborn],
  });
  if (refusal !== null) return yield* Effect.fail(refusal);
});

const changesChain = (command: OrchestrationV2ServerCommand) =>
  (command.type === "thread.metadata.update" && command.nukoBotChain !== undefined) ||
  (command.type === "thread.create" && command.botConfig !== undefined) ||
  command.type === "thread.unarchive";

/**
 * Runs every command that can change the chain behind one lock, from its check to its commit, so
 * two clients editing at once cannot each pass against the old roster. A Bot restored from the
 * archive gives up, under the same lock, a chief marker or a manager that would break the chain.
 */
export const nukoWithChainLock = <A, E, R>(
  dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
  projectionStore: Store,
) => {
  const lock = Semaphore.makeUnsafe(1);
  const repairRestored = Effect.fn("Nuko.repairRestored")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.unarchive" }>,
  ) {
    const thread = yield* projectionStore
      .findThread(command.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread?.botConfig == null) return;
    const repair = nukoRestoreRepair(command.threadId, yield* liveRoster(projectionStore));
    if (repair === null) return;
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`${command.commandId}:nuko-restore`),
      threadId: command.threadId,
      nukoBotChain: repair,
    });
  });
  return (command: OrchestrationV2ServerCommand): Effect.Effect<A, E, R> =>
    changesChain(command)
      ? lock.withPermits(1)(
          dispatch(command).pipe(
            Effect.tap(() =>
              command.type === "thread.unarchive"
                ? repairRestored(command).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("A restored Bot's place in the chain was not repaired.", {
                        cause,
                      }),
                    ),
                  )
                : Effect.void,
            ),
          ),
        )
      : dispatch(command);
};

/** The botConfig a checked update leaves; nothing when the command does not touch the chain. */
export const nukoBotChainPatch = (
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  command: MetadataUpdate,
): { readonly botConfig?: ThreadBotConfig } =>
  thread.botConfig == null || command.nukoBotChain === undefined
    ? {}
    : { botConfig: applyNukoBotChainUpdate(thread.botConfig, command.nukoBotChain) };

const ChainBot = Schema.Struct({
  threadId: ThreadId,
  name: Schema.String,
  title: Schema.optional(Schema.String),
});

/** What t3_bot_memory_read adds: the Bot's own title and its place in the chain. */
export const NukoMemoryReadFields = {
  title: Schema.optional(Schema.String),
  chief: Schema.optional(Schema.Boolean),
  reportsTo: Schema.optional(ChainBot),
  reportsToYou: Schema.optional(Schema.Array(ChainBot)),
};

const chainBot = (bot: NukoNamedChainBot) => ({
  threadId: ThreadId.make(bot.id),
  name: bot.name,
  ...(bot.botConfig?.title === undefined ? {} : { title: bot.botConfig.title }),
});

/** The calling Bot's title, whom it reports to, and who reports to it. */
export const nukoMemoryReadChain = Effect.fn("Nuko.memoryReadChain")(function* (
  threadId: ThreadId,
  bots: BotService.BotService["Service"],
  threads: ThreadManagementService.ThreadManagementService["Service"],
) {
  const self = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const others = yield* bots.otherBots(threadId);
  const roster = yield* loadRoster([{ threadId, name: self?.title ?? "" }, ...others], (id) =>
    id === threadId
      ? Effect.succeed(self?.botConfig)
      : threads.getThreadShell(id).pipe(
          Effect.map((shell) => shell?.botConfig),
          Effect.orElseSucceed(() => undefined),
        ),
  );
  const me = roster[0]!;
  const manager = nukoReportsTo(me, roster);
  const reports = nukoDirectReports(me, roster);
  return {
    ...(me.botConfig?.title === undefined ? {} : { title: me.botConfig.title }),
    ...(nukoChief(roster)?.id === me.id ? { chief: true } : {}),
    ...(manager === undefined ? {} : { reportsTo: chainBot(manager) }),
    ...(reports.length === 0 ? {} : { reportsToYou: reports.map(chainBot) }),
  };
});
