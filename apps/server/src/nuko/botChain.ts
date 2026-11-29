import {
  applyNukoBotChainUpdate,
  type NukoBotChainUpdate,
  type NukoNamedChainBot,
  nukoBotChainRefusal,
  nukoChainOfConfig,
  nukoChief,
  nukoDirectReports,
  nukoNotificationsRefusal,
  nukoReportsTo,
  nukoRestoreRepair,
  NukoOpenWorkItem,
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
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { NukoMemoryReadProjectFields, nukoMemoryReadProjects } from "./botProjects.ts";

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
const nukoCheckBotChain = Effect.fn("Nuko.checkBotChain")(function* (
  command: MetadataUpdate,
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const update = command.nukoBotChain;
  if (update === undefined) return;
  if (thread.botConfig == null)
    return yield* Effect.fail(`Thread ${command.threadId} is not a Bot.`);
  const { messagedKind, messagePreview, progress, openWork, openWorkHidden, ...settings } = update;
  if (
    progress !== undefined &&
    (messagedKind !== undefined ||
      messagePreview !== undefined ||
      openWork !== undefined ||
      openWorkHidden !== undefined ||
      command.botMessagedAt !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("A Bot's progress line changes on its own.");
  }
  if (
    (openWork !== undefined || openWorkHidden !== undefined) &&
    (messagedKind !== undefined ||
      messagePreview !== undefined ||
      command.botMessagedAt !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("A Bot's open work changes on its own.");
  }
  if (
    command.botMuteChildren !== undefined ||
    command.botAvatar !== undefined ||
    (command.botMessagedAt !== undefined &&
      Object.values(settings).some((value) => value !== undefined)) ||
    ((messagedKind !== undefined || messagePreview !== undefined) &&
      command.botMessagedAt === undefined)
  ) {
    return yield* Effect.fail("Change a Bot's place in the chain on its own.");
  }
  // Notification settings and the message mark do not touch the chain, so no roster is read.
  if (
    settings.reportsTo === undefined &&
    settings.title === undefined &&
    settings.chief === undefined
  ) {
    const refusal = nukoNotificationsRefusal(settings.notifications);
    if (refusal !== null) return yield* Effect.fail(refusal);
    return;
  }
  const bots = yield* liveRoster(projectionStore);
  const refusal = nukoBotChainRefusal({ botId: command.threadId, update, bots });
  if (refusal !== null) return yield* Effect.fail(refusal);
});

/**
 * Nuko's checks for a metadata update: the reporting chain, and the approval questions a Bot keeps
 * open for Julio. Each changes the Bot's config on its own, so no other config field is lost.
 */
export const nukoCheckUpdate = Effect.fn("Nuko.checkUpdate")(function* (
  command: MetadataUpdate,
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
) {
  if (command.nukoApprovalQuestions !== undefined) {
    if (thread.botConfig == null)
      return yield* Effect.fail(`Thread ${command.threadId} is not a Bot.`);
    if (
      command.nukoBotChain !== undefined ||
      command.botMuteChildren !== undefined ||
      command.botAvatar !== undefined ||
      command.botMessagedAt !== undefined
    ) {
      return yield* Effect.fail("Change a Bot's approval questions on their own.");
    }
  }
  yield* nukoCheckBotChain(command, thread, projectionStore);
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

// A progress line or open work moves nothing in the chain, so it skips the lock chain changes take.
const progressOnly = (update: NukoBotChainUpdate | undefined) =>
  update !== undefined &&
  (update.progress !== undefined ||
    update.openWork !== undefined ||
    update.openWorkHidden !== undefined) &&
  Object.entries(update).every(
    ([key, value]) =>
      key === "progress" || key === "openWork" || key === "openWorkHidden" || value === undefined,
  );

const changesChain = (command: OrchestrationV2ServerCommand) =>
  (command.type === "thread.metadata.update" &&
    ((command.nukoBotChain !== undefined && !progressOnly(command.nukoBotChain)) ||
      command.groupedUnderThreadId !== undefined ||
      command.nukoApprovalQuestions !== undefined)) ||
  (command.type === "thread.create" && command.botConfig !== undefined) ||
  command.type === "thread.unarchive";

/** Metadata keys Nuko adds that arrange Bots without being activity on the thread. */
export const NUKO_ORGANIZE_ONLY_KEYS = ["nukoBotChain", "nukoApprovalQuestions"] as const;

const BOT_APPROVAL_PREFIX = "nuko-bot-approval:";

/** The command id of a Bot's answer to a worker's approval, which names the Bot. */
export const nukoBotApprovalCommandId = (botId: ThreadId, unique: string) =>
  CommandId.make(`${BOT_APPROVAL_PREFIX}${encodeURIComponent(botId)}:${unique}`);

const approvingBot = (command: OrchestrationV2ServerCommand) => {
  if (command.type !== "runtime-request.respond") return undefined;
  if (!command.commandId.startsWith(BOT_APPROVAL_PREFIX)) return undefined;
  const encoded = command.commandId.slice(BOT_APPROVAL_PREFIX.length).split(":")[0] ?? "";
  return ThreadId.make(decodeURIComponent(encoded));
};

/**
 * Why a Bot's answer cannot go through now: the worker left it, the Bot is gone, or the Bot asked
 * Julio about this request, which makes accepting it his alone. Null when it can.
 */
const botApprovalRefusal = Effect.fn("Nuko.botApprovalRefusal")(function* (
  command: Extract<OrchestrationV2ServerCommand, { readonly type: "runtime-request.respond" }>,
  botId: ThreadId,
  projectionStore: Store,
) {
  const [bot, worker] = yield* Effect.all([
    projectionStore.findThread(botId).pipe(Effect.orElseSucceed(() => null)),
    projectionStore.findThread(command.threadId).pipe(Effect.orElseSucceed(() => null)),
  ]);
  if (
    bot?.botConfig == null ||
    bot.archivedAt !== null ||
    bot.deletedAt !== null ||
    worker === null ||
    worker.id === botId ||
    worker.botConfig != null ||
    worker.deletedAt !== null ||
    worker.groupedUnderThreadId !== botId
  ) {
    return `Thread ${command.threadId} is not this Bot's worker, so its approvals are not the Bot's to answer.`;
  }
  const asked = (bot.botConfig.approvalQuestions ?? []).some(
    (open) => open.threadId === command.threadId && open.requestId === command.requestId,
  );
  if (command.decision !== "decline" && asked) {
    return "The Bot asked Julio about this approval, so only he can accept it.";
  }
  return null;
});

/**
 * One lock, check to commit, for every command that changes the chain or a Bot's workers, and for
 * a Bot's answer to a worker's approval: a moved worker or a request handed to Julio cannot be
 * answered by the old Bot in between. A restored Bot gives up what would break the chain.
 */
export const nukoWithChainLock = <A, E, R, E2>(
  dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<A, E, R>,
  projectionStore: Store,
  refuse: (
    command: OrchestrationV2ServerCommand,
  ) => <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, E2, Z>,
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
  return (command: OrchestrationV2ServerCommand): Effect.Effect<A, E | E2, R> => {
    const botId = approvingBot(command);
    if (botId !== undefined && command.type === "runtime-request.respond") {
      return lock.withPermits(1)(
        Effect.gen(function* () {
          const refusal = yield* botApprovalRefusal(command, botId, projectionStore);
          if (refusal !== null) return yield* Effect.fail(refusal).pipe(refuse(command));
          return yield* dispatch(command);
        }),
      );
    }
    return changesChain(command)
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
};

/** The botConfig a checked update leaves; nothing when the command touches no Nuko field. */
export const nukoBotConfigPatch = (
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  command: MetadataUpdate,
): { readonly botConfig?: ThreadBotConfig } => {
  if (thread.botConfig == null) return {};
  if (command.nukoBotChain !== undefined)
    return {
      // The check lets only `messagedAt` arrive with a Nuko change, so it is kept here.
      botConfig: applyNukoBotChainUpdate(
        command.botMessagedAt === undefined
          ? thread.botConfig
          : { ...thread.botConfig, messagedAt: command.botMessagedAt },
        command.nukoBotChain,
      ),
    };
  if (command.nukoApprovalQuestions === undefined) return {};
  const { approvalQuestions: _old, ...rest } = thread.botConfig;
  return {
    botConfig:
      command.nukoApprovalQuestions.length === 0
        ? rest
        : { ...rest, approvalQuestions: command.nukoApprovalQuestions },
  };
};

const ChainBot = Schema.Struct({
  threadId: ThreadId,
  name: Schema.String,
  title: Schema.optional(Schema.String),
});

/** What t3_bot_memory_read adds: the Bot's own title, its place in the chain, and its projects. */
export const NukoMemoryReadFields = {
  title: Schema.optional(Schema.String),
  chief: Schema.optional(Schema.Boolean),
  reportsTo: Schema.optional(ChainBot),
  reportsToYou: Schema.optional(Schema.Array(ChainBot)),
  ...NukoMemoryReadProjectFields,
  /** Threads you started or handed work to that you still owe Julio a result for. */
  openWork: Schema.optional(Schema.Array(NukoOpenWorkItem)),
};

const chainBot = (bot: NukoNamedChainBot) => ({
  threadId: ThreadId.make(bot.id),
  name: bot.name,
  ...(bot.botConfig?.title === undefined ? {} : { title: bot.botConfig.title }),
});

/** The Bot's open items, without the ones it closed, which are shown only to Julio. */
const nukoMemoryReadOpenWork = (items: ReadonlyArray<NukoOpenWorkItem> | undefined) => {
  const open = items?.filter((item) => item.state !== "closed") ?? [];
  return open.length === 0 ? {} : { openWork: open };
};

/** The calling Bot's title, whom it reports to, who reports to it, and the projects it looks after. */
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
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return {
    ...(me.botConfig?.title === undefined ? {} : { title: me.botConfig.title }),
    ...(nukoChief(roster)?.id === me.id ? { chief: true } : {}),
    ...(manager === undefined ? {} : { reportsTo: chainBot(manager) }),
    ...(reports.length === 0 ? {} : { reportsToYou: reports.map(chainBot) }),
    ...(yield* nukoMemoryReadProjects(me, roster, scope.environmentId)),
    ...nukoMemoryReadOpenWork(me.botConfig?.openWork),
  };
});
