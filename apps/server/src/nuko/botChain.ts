import {
  applyNukoBotChainUpdate,
  type NukoApprovalRule,
  type NukoBotChainUpdate,
  type NukoBotProject,
  type NukoNamedChainBot,
  nukoApprovalRuleRefusal,
  nukoBotChainRefusal,
  nukoChangesApprovalRules,
  nukoBotGoalsListRefusal,
  nukoBotGoalsRefusal,
  nukoBotToolsRefusal,
  nukoChainOfConfig,
  nukoChief,
  nukoIsBot,
  nukoDirectReports,
  nukoNotificationsRefusal,
  nukoReportsTo,
  nukoReportsUpTo,
  nukoRestoreRepair,
  nukoSameProject,
  nukoSameToolRef,
  NukoBotQuestionId,
  NukoBotQuestionOption,
  NukoOpenWorkItem,
  type NukoBotTools,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  CommandId,
  IsoDateTime,
  type ProjectId,
  ThreadId,
  type ThreadBotConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  NukoAuthorityEditor,
  nukoAddsSecretNames,
  NukoSecretReferenceEditor,
} from "./actsForMe.ts";
import {
  NUKO_TOOLS_BOT_BUSY_PREFIX,
  NUKO_TOOLS_CHANGE_REFUSED,
  NUKO_TOOLS_HOME_CHANGED,
  nukoHomeSessionsEnd,
  nukoSameTools,
  nukoToolsAfterUpdate,
} from "./botHome.ts";
import { nukoBotRoster } from "./botRoster.ts";
import {
  NukoMemoryReadGoalFields,
  nukoGoalSecretRefusal,
  nukoMemoryReadGoals,
} from "./botGoals.ts";
import { NukoMemoryReadProjectFields, nukoMemoryReadProjects } from "./botProjects.ts";
import { resolveServerProtectedFolders } from "./fileRead/serverProtectedFolders.ts";
import { nukoMemoryOffNotice } from "./memory/setupNudge.ts";
import { getRecentAutoRetirements } from "./memory/corrections.ts";
import { nukoReadServiceAccountsNote } from "./serviceAccounts.ts";
import { nukoReadVoice } from "./voice/store.ts";
import { renderOwnerText } from "./owner.ts";

type MetadataUpdate = Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>;
type ThreadCreate = Extract<OrchestrationV2Command, { readonly type: "thread.create" }>;
type Store = ProjectionStore.ProjectionStoreV2["Service"];
/** Checks whether `after`'s skills clash with `home`'s skills by name or normalized link folder. */
export type NukoHomeSkillClashCheck = (input: {
  readonly home: NukoBotProject;
  readonly providerInstanceId: string;
  readonly before: NukoBotTools | null | undefined;
  readonly after: NukoBotTools | null | undefined;
}) => Effect.Effect<string | null>;
/** Whether a local project row still exists and is not deleted. */
export type NukoProjectExists = (projectId: ProjectId) => Effect.Effect<boolean, string>;

export interface NukoCommitGuard {
  readonly projectIds?: ReadonlyArray<ProjectId>;
  readonly managers?: ReadonlyArray<ThreadId>;
  readonly refusalPrefix?: string;
}

/** Refusal when a manager loses reporting-line access before its queued tool edit commits. */
export const nukoLostManagerAccessRefusal = (threadId: string, managerId: string): string =>
  `Bot ${threadId} no longer reports to ${managerId}, so its tool change was not saved.`;

/** Refusal when a save adds a pick from, or relies on, one or more deleted local projects. */
export const nukoDeletedProjectsRefusal = (projectIds: ReadonlyArray<ProjectId>): string =>
  projectIds
    .map(
      (projectId) =>
        `Project ${projectId} is no longer on this machine, so names from it can't be saved. Name the place that has them, or leave them out.`,
    )
    .join("\n");

/** Local project ids newly referenced by `after` (or relied on by `whenHome`) that must exist. */
const requiredLocalToolProjects = (
  before: NukoBotTools | null | undefined,
  after: NukoBotTools | null | undefined,
  localEnvironmentId: string | undefined,
  whenHome?: NukoBotProject | null,
): ReadonlyArray<ProjectId> => {
  const priorSkills = before?.skills ?? [];
  const priorServers = before?.mcpServers ?? [];
  const ids = new Set<ProjectId>();
  const add = (project: NukoBotProject) => {
    if (localEnvironmentId === undefined || project.environmentId === localEnvironmentId)
      ids.add(project.projectId);
  };
  for (const ref of after?.skills ?? []) {
    if (ref.from.kind === "project" && !priorSkills.some((saved) => nukoSameToolRef(saved, ref)))
      add(ref.from.project);
  }
  for (const ref of after?.mcpServers ?? []) {
    if (ref.from.kind === "project" && !priorServers.some((saved) => nukoSameToolRef(saved, ref)))
      add(ref.from.project);
  }
  if (whenHome != null) add(whenHome);
  return [...ids];
};

const checkProjectsExist = Effect.fn("Nuko.checkProjectsExist")(function* (
  projectIds: ReadonlyArray<ProjectId>,
  projectExists: NukoProjectExists,
) {
  const gone: Array<ProjectId> = [];
  for (const projectId of projectIds) {
    if (!(yield* projectExists(projectId))) gone.push(projectId);
  }
  return gone;
});

const unreadable = () => "The Bots could not be read.";

const namedBot = (
  thread: Pick<OrchestrationV2AppThread, "id" | "title" | "lineage" | "botConfig">,
): NukoNamedChainBot => ({
  id: thread.id,
  name: thread.title,
  lineage: thread.lineage,
  botConfig: thread.botConfig,
});

const liveRoster = (projection: Store) =>
  nukoBotRoster(projection).pipe(
    Effect.map((threads) => threads.map(namedBot)),
    Effect.mapError(unreadable),
  );

/**
 * Refuses a reporting change the chain cannot take: a second chief, a cycle, a Bot that is not
 * live. Fails with the reason, which the orchestrator returns as the command's error.
 */
const nukoCheckBotChain = Effect.fn("Nuko.checkBotChain")(function* (
  command: MetadataUpdate,
  thread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage" | "modelSelection">,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  homeSkillClash: NukoHomeSkillClashCheck,
  projectExists: NukoProjectExists,
  localEnvironmentId: string | undefined,
) {
  const update = command.nukoBotChain;
  if (update === undefined) return undefined;
  // Waiting cannot cure a refusal of the names themselves, so a queued change is told apart.
  const refusedForGood = (reason: string) =>
    Effect.fail(
      update.toolsChange === undefined ? reason : `${NUKO_TOOLS_CHANGE_REFUSED}${reason}`,
    );
  if (!nukoIsBot(thread, true))
    return yield* refusedForGood(`Thread ${command.threadId} is not a Bot.`);
  if (update.actsForMe !== undefined) {
    const editor = yield* Effect.serviceOption(NukoAuthorityEditor);
    if (editor._tag === "None" || !editor.value)
      return yield* Effect.fail(
        renderOwnerText("Only {{owner}} can change Acts for me from the Bot page."),
      );
  }
  // Rules widen what is approved without the Bot, so like Acts for me only the owner's page sets them.
  if (nukoChangesApprovalRules(update)) {
    const editor = yield* Effect.serviceOption(NukoAuthorityEditor);
    if (editor._tag === "None" || !editor.value)
      return yield* Effect.fail(
        renderOwnerText("Only {{owner}} can change approval rules, from the Bot's page."),
      );
    const refusal = nukoApprovalRuleRefusal(thread.botConfig.approvalRules, update);
    if (refusal !== null) return yield* Effect.fail(refusal);
  }
  if (
    update.addApprovalLapse !== undefined &&
    (yield* Effect.serviceOption(NukoAuthorityEditor))._tag === "Some"
  )
    return yield* Effect.fail("A lapsed approval is recorded by the server.");
  const managers = (update.toolsChange?.requestedBy ?? []).filter(
    (managerId) => managerId !== command.threadId,
  );
  if (managers.length > 0) {
    const bots = yield* liveRoster(projectionStore);
    for (const managerId of managers) {
      if (!nukoReportsUpTo(command.threadId, managerId, bots)) {
        return yield* refusedForGood(nukoLostManagerAccessRefusal(command.threadId, managerId));
      }
    }
  }
  // Its names pick vault items and servers; a client needs the settings grant. Server-side
  // callers (the Bot's own tool, in the owner's turn) carry no grant at all.
  // With `toolsChange`, `tools` and `toolsBase` are only for an older server, which refuses a
  // base without the set: a page sends that when the set would be over a limit.
  if (update.toolsBase !== undefined && update.toolsChange === undefined) {
    if (update.tools === undefined) return yield* Effect.fail("A tools base needs the new tools.");
    if (!nukoSameTools(thread.botConfig.tools, update.toolsBase))
      return yield* Effect.fail("A newer edit saved this Bot's tools.");
  }
  const whenHome = update.toolsChange?.whenHome;
  if (whenHome !== undefined) {
    const home = thread.botConfig.homeProject;
    if (
      whenHome === null
        ? home !== undefined
        : home === undefined || !nukoSameProject(home, whenHome)
    )
      return yield* refusedForGood(NUKO_TOOLS_HOME_CHANGED);
  }
  // The set this update leaves. `toolsChange` is read against the saved names here, under the
  // thread's command lock, so it never undoes a change saved a moment earlier.
  const tools = nukoToolsAfterUpdate(thread, update);
  if (update.toolsChange !== undefined && tools != null) {
    const refusal = nukoBotToolsRefusal(tools);
    if (refusal !== null) return yield* refusedForGood(refusal);
  }
  if (nukoAddsSecretNames(thread.botConfig.tools?.secrets, tools?.secrets ?? undefined)) {
    const secrets = yield* Effect.serviceOption(NukoSecretReferenceEditor);
    if (secrets._tag === "Some" && !secrets.value)
      return yield* Effect.fail(
        "Only a device that can manage providers and secrets can give a Bot secret names.",
      );
  }
  let requiredProjectIds: ReadonlyArray<ProjectId> | undefined;
  if (tools !== undefined || whenHome != null) {
    if (tools !== undefined) {
      const editor = yield* Effect.serviceOption(NukoAuthorityEditor);
      if (editor._tag === "Some" && !editor.value)
        return yield* Effect.fail(
          "Only a device that can change settings can change a Bot's tools.",
        );
      const home =
        update.homeProject === undefined ? thread.botConfig.homeProject : update.homeProject;
      if (home != null && (tools?.skills ?? []).length > 0) {
        const clash = yield* homeSkillClash({
          home,
          providerInstanceId: thread.modelSelection.instanceId,
          before: thread.botConfig.tools,
          after: tools,
        });
        if (clash !== null) return yield* refusedForGood(clash);
      }
    }
    const projectIds = requiredLocalToolProjects(
      thread.botConfig.tools,
      tools,
      localEnvironmentId,
      whenHome,
    );
    if (projectIds.length > 0) {
      const gone = yield* checkProjectsExist(projectIds, projectExists);
      if (gone.length > 0) return yield* refusedForGood(nukoDeletedProjectsRefusal(gone));
      requiredProjectIds = projectIds;
    }
  }
  const commitGuard: NukoCommitGuard | undefined =
    requiredProjectIds !== undefined || managers.length > 0
      ? {
          ...(requiredProjectIds === undefined ? {} : { projectIds: requiredProjectIds }),
          ...(managers.length === 0 ? {} : { managers }),
          ...(update.toolsChange === undefined ? {} : { refusalPrefix: NUKO_TOOLS_CHANGE_REFUSED }),
        }
      : undefined;
  // Clients carry the editor grant, true or false; only the server's own callers carry none.
  if (
    update.toolsNeedYou !== undefined &&
    (yield* Effect.serviceOption(NukoAuthorityEditor))._tag === "Some"
  )
    return yield* Effect.fail("Whether a Bot's tools need you is set by the server.");
  if (
    (update.chatLine !== undefined ||
      update.replaceChatLineIfAt !== undefined ||
      update.replaceMessagePreviewIfAt !== undefined) &&
    (yield* Effect.serviceOption(NukoAuthorityEditor))._tag === "Some"
  )
    return yield* Effect.fail("A Bot's latest chat line is set by the server.");
  const {
    messagedKind,
    messagedListOnly,
    messagedPriority,
    messagePreview,
    replaceMessagePreviewIfAt,
    progress,
    chatLine,
    replaceChatLineIfAt,
    openWork,
    openWorkHidden,
    toolsNeedYou,
    ...settings
  } = update;
  if (replaceChatLineIfAt !== undefined && chatLine === undefined) {
    return yield* Effect.fail("A Bot's latest chat line repair requires chatLine.");
  }
  if (
    replaceMessagePreviewIfAt !== undefined &&
    (messagePreview === undefined ||
      messagedKind !== undefined ||
      messagedListOnly !== undefined ||
      messagedPriority !== undefined ||
      command.botMessagedAt !== undefined)
  ) {
    return yield* Effect.fail("A Bot's message preview repair changes only messagePreview.");
  }
  // Set only with messagedAt, like the message's kind and preview (except conditional preview repair).
  const messageMark =
    messagedKind !== undefined ||
    messagedListOnly !== undefined ||
    messagedPriority !== undefined ||
    (messagePreview !== undefined && replaceMessagePreviewIfAt === undefined);
  const previewRepair = replaceMessagePreviewIfAt !== undefined;
  if (
    previewRepair &&
    (chatLine !== undefined ||
      progress !== undefined ||
      openWork !== undefined ||
      openWorkHidden !== undefined ||
      toolsNeedYou !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("A Bot's message preview repair changes on its own.");
  }
  if (
    chatLine !== undefined &&
    (messageMark ||
      progress !== undefined ||
      openWork !== undefined ||
      openWorkHidden !== undefined ||
      toolsNeedYou !== undefined ||
      command.botMessagedAt !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("A Bot's latest chat line changes on its own.");
  }
  if (
    progress !== undefined &&
    (messageMark ||
      openWork !== undefined ||
      openWorkHidden !== undefined ||
      toolsNeedYou !== undefined ||
      command.botMessagedAt !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("A Bot's progress line changes on its own.");
  }
  if (
    (openWork !== undefined || openWorkHidden !== undefined) &&
    (messageMark ||
      command.botMessagedAt !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("A Bot's open work changes on its own.");
  }
  if (
    toolsNeedYou !== undefined &&
    (messageMark ||
      openWork !== undefined ||
      openWorkHidden !== undefined ||
      command.botMessagedAt !== undefined ||
      Object.values(settings).some((value) => value !== undefined))
  ) {
    return yield* Effect.fail("Whether a Bot's tools need you changes on its own.");
  }
  if (
    command.botMuteChildren !== undefined ||
    command.botAvatar !== undefined ||
    (command.botMessagedAt !== undefined &&
      Object.values(settings).some((value) => value !== undefined)) ||
    (messageMark && command.botMessagedAt === undefined)
  ) {
    return yield* Effect.fail("Change a Bot's place in the chain on its own.");
  }
  const goalsRefusal = nukoBotGoalsRefusal(thread.botConfig.goals, {
    add: settings.addGoal,
    change: settings.changeGoal,
    remove: settings.removeGoal,
  });
  if (goalsRefusal !== null) return yield* Effect.fail(goalsRefusal);
  if (settings.addGoal !== undefined || settings.changeGoal !== undefined) {
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const protectedPaths = Option.isSome(serverConfig)
      ? yield* Effect.promise(() => resolveServerProtectedFolders(serverConfig.value))
      : [];
    const goalSecretRefusal =
      settings.addGoal !== undefined
        ? nukoGoalSecretRefusal(settings.addGoal, protectedPaths)
        : settings.changeGoal !== undefined
          ? nukoGoalSecretRefusal(settings.changeGoal, protectedPaths)
          : null;
    if (goalSecretRefusal !== null) return yield* Effect.fail(goalSecretRefusal);
  }
  // A turn that has started keeps the folder it resolved, even before its session is recorded.
  if (nukoHomeSessionsEnd(thread, settings)) {
    const { runs } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      })
      .pipe(Effect.mapError(unreadable));
    if (runs.length > 0)
      return yield* Effect.fail(
        tools !== undefined && settings.homeProject === undefined
          ? `${NUKO_TOOLS_BOT_BUSY_PREFIX}its skills and tools.`
          : `${NUKO_TOOLS_BOT_BUSY_PREFIX}its home project.`,
      );
  }
  // Notification settings, goals and the message mark do not touch the chain, so no roster is read.
  if (
    settings.reportsTo === undefined &&
    settings.title === undefined &&
    settings.chief === undefined
  ) {
    const refusal = nukoNotificationsRefusal(settings.notifications);
    if (refusal !== null) return yield* Effect.fail(refusal);
    return commitGuard;
  }
  const bots = yield* liveRoster(projectionStore);
  const refusal = nukoBotChainRefusal({ botId: command.threadId, update, bots });
  if (refusal !== null) return yield* Effect.fail(refusal);
  return commitGuard;
});

/**
 * Nuko's checks for a metadata update: the reporting chain, and the approval questions a Bot keeps
 * open for the owner. Each changes the Bot's config on its own, so no other config field is lost.
 */
export const nukoCheckUpdate = Effect.fn("Nuko.checkUpdate")(function* (
  command: MetadataUpdate,
  thread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage" | "modelSelection">,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  homeSkillClash: NukoHomeSkillClashCheck,
  projectExists: NukoProjectExists,
  localEnvironmentId: string | undefined,
) {
  if (command.nukoApprovalQuestions !== undefined) {
    if (!nukoIsBot(thread, true))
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
  return yield* nukoCheckBotChain(
    command,
    thread,
    projectionStore,
    homeSkillClash,
    projectExists,
    localEnvironmentId,
  );
});

/** The same check for a Bot created with chain fields: it joins the roster as it is born. */
export const nukoCheckBotCreate = Effect.fn("Nuko.checkBotCreate")(function* (
  command: ThreadCreate,
  projectionStore: Store,
  homeSkillClash: NukoHomeSkillClashCheck,
  projectExists: NukoProjectExists,
  localEnvironmentId: string | undefined,
) {
  if (command.botConfig?.actsForMe === true)
    return yield* Effect.fail("Set Acts for me after creating the Bot.");
  if (
    command.botConfig?.approvalRules !== undefined ||
    command.botConfig?.approvalLapses !== undefined
  )
    return yield* Effect.fail("Add approval rules after creating the Bot.");
  if (
    command.botConfig?.toolsNeedYou !== undefined &&
    (yield* Effect.serviceOption(NukoAuthorityEditor))._tag === "Some"
  )
    return yield* Effect.fail("Whether a Bot's tools need you is set by the server.");
  if (
    command.botConfig?.chatLine !== undefined &&
    (yield* Effect.serviceOption(NukoAuthorityEditor))._tag === "Some"
  )
    return yield* Effect.fail("A Bot's latest chat line is set by the server.");
  if (nukoAddsSecretNames(undefined, command.botConfig?.tools?.secrets)) {
    const secrets = yield* Effect.serviceOption(NukoSecretReferenceEditor);
    if (secrets._tag === "Some" && !secrets.value)
      return yield* Effect.fail(
        "Only a device that can manage providers and secrets can give a Bot secret names.",
      );
  }
  if (command.botConfig?.goals !== undefined) {
    const listRefusal = nukoBotGoalsListRefusal(command.botConfig.goals);
    if (listRefusal !== null) return yield* Effect.fail(listRefusal);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const protectedPaths = Option.isSome(serverConfig)
      ? yield* Effect.promise(() => resolveServerProtectedFolders(serverConfig.value))
      : [];
    for (const goal of command.botConfig.goals) {
      const secretRefusal = nukoGoalSecretRefusal(goal, protectedPaths);
      if (secretRefusal !== null) return yield* Effect.fail(secretRefusal);
    }
  }
  let commitGuard: NukoCommitGuard | undefined;
  if (command.botConfig?.tools !== undefined) {
    const editor = yield* Effect.serviceOption(NukoAuthorityEditor);
    if (editor._tag === "Some" && !editor.value)
      return yield* Effect.fail("Only a device that can change settings can give a Bot tools.");
  }
  if (command.botConfig !== undefined && command.botConfig.standbyOf === undefined) {
    const home = command.botConfig.homeProject;
    if (home !== undefined && (command.botConfig.tools?.skills ?? []).length > 0) {
      const clash = yield* homeSkillClash({
        home,
        providerInstanceId: command.modelSelection.instanceId,
        before: undefined,
        after: command.botConfig.tools,
      });
      if (clash !== null) return yield* Effect.fail(clash);
    }
    const projectIds = requiredLocalToolProjects(
      undefined,
      command.botConfig.tools,
      localEnvironmentId,
      home,
    );
    if (projectIds.length > 0) {
      const gone = yield* checkProjectsExist(projectIds, projectExists);
      if (gone.length > 0) return yield* Effect.fail(nukoDeletedProjectsRefusal(gone));
      commitGuard = { projectIds };
    }
  }
  const update = command.botConfig === undefined ? null : nukoChainOfConfig(command.botConfig);
  if (update === null) return commitGuard;
  const bots = yield* liveRoster(projectionStore);
  // It joins with no chain fields; the update below is what it asks for.
  const newborn: NukoNamedChainBot = {
    id: command.threadId,
    name: command.title,
    lineage: { parentThreadId: null },
    botConfig: {},
  };
  const refusal = nukoBotChainRefusal({
    botId: command.threadId,
    update,
    bots: [...bots, newborn],
  });
  if (refusal !== null) return yield* Effect.fail(refusal);
  return commitGuard;
});

// A progress or chat line or open work moves nothing in the chain, so it skips the lock chain
// changes take.
const SERVER_STATUS_KEYS = new Set([
  "progress",
  "chatLine",
  "openWork",
  "openWorkHidden",
  "toolsNeedYou",
]);
const progressOnly = (update: NukoBotChainUpdate | undefined) =>
  update !== undefined &&
  Object.entries(update).some(
    ([key, value]) => SERVER_STATUS_KEYS.has(key) && value !== undefined,
  ) &&
  Object.entries(update).every(
    ([key, value]) => SERVER_STATUS_KEYS.has(key) || value === undefined,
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

/** FNV-1a over the text: enough to tell an edited rule set from the one that was checked. */
const textStamp = (text: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16)}${text.length.toString(16)}`;
};

/** A stamp of the whole rule set an answer was decided under; any added or edited rule changes it. */
const nukoApprovalRulesStamp = (
  rules: ReadonlyArray<Pick<NukoApprovalRule, "id" | "kind" | "text">> | undefined,
) =>
  textStamp(
    (rules ?? []).map(({ id, kind, text }) => `${id}\u0000${kind}\u0000${text}`).join("\u0001"),
  );

/** The command id of a Bot's answer to a worker's approval, which names the Bot. */
export const nukoBotApprovalCommandId = (
  botId: ThreadId,
  unique: string,
  needsAuthority = false,
  /** The rule set the answer was decided under; the lock refuses an accept if it changed. */
  rules?: ReadonlyArray<Pick<NukoApprovalRule, "id" | "kind" | "text">>,
  /** The saved Allow rule that approved it without the Bot, for the record. */
  ruleId?: string,
) =>
  CommandId.make(
    `${BOT_APPROVAL_PREFIX}${encodeURIComponent(botId)}:${needsAuthority ? "authority:" : ""}${rules === undefined ? "" : `rules:${nukoApprovalRulesStamp(rules)}:`}${ruleId === undefined ? "" : `rule:${encodeURIComponent(ruleId)}:`}${unique}`,
  );

/** The rule-set stamp a Bot approval command carries, or undefined when it carries none. */
const approvalRulesStampOf = (commandId: string, botId: ThreadId) => {
  const rest = commandId.slice(`${BOT_APPROVAL_PREFIX}${encodeURIComponent(botId)}:`.length);
  return /^(?:authority:)?rules:([^:]*):/u.exec(rest)?.[1];
};

const approvingBot = (command: OrchestrationV2ServerCommand) => {
  if (command.type !== "runtime-request.respond") return undefined;
  if (!command.commandId.startsWith(BOT_APPROVAL_PREFIX)) return undefined;
  const encoded = command.commandId.slice(BOT_APPROVAL_PREFIX.length).split(":")[0] ?? "";
  return ThreadId.make(decodeURIComponent(encoded));
};

/**
 * Why a Bot's answer cannot go through now: the worker left it, the Bot is gone, or the Bot asked
 * The owner about this request, which makes accepting it his alone. Null when it can.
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
    !nukoIsBot(bot) ||
    bot.archivedAt !== null ||
    bot.deletedAt !== null ||
    worker === null ||
    worker.id === botId ||
    nukoIsBot(worker, true) ||
    worker.deletedAt !== null ||
    worker.groupedUnderThreadId !== botId
  ) {
    return `Thread ${command.threadId} is not this Bot's worker, so its approvals are not the Bot's to answer.`;
  }
  const isUserInputAccept =
    command.decision === undefined &&
    command.answers !== undefined &&
    !Object.values(command.answers).every(
      (answer) =>
        answer === "Don't allow" ||
        (Array.isArray(answer) && answer.length === 1 && answer[0] === "Don't allow"),
    );
  const isAccept = command.decision === "accept" || isUserInputAccept;
  if (isUserInputAccept) {
    let launchedByBot = worker.lineage.parentThreadId === botId;
    if (!launchedByBot && worker.createdBy === "agent" && worker.creationSource === "mcp") {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["messages"], { messageRoles: ["user"] })
        .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
      const first = records.messages.reduce<(typeof records.messages)[number] | undefined>(
        (earliest, message) =>
          earliest === undefined || message.createdAt < earliest.createdAt ? message : earliest,
        undefined,
      );
      launchedByBot = first?.senderThreadId === botId;
    }
    if (!launchedByBot) {
      return `Thread ${command.threadId} was not launched by this Bot, so its secrets approvals are not the Bot's to accept.`;
    }
    const ownsProject =
      (bot.botConfig.projects ?? []).some((entry) => entry.projectId === worker.projectId) ||
      bot.botConfig.homeProject?.projectId === worker.projectId;
    if (!ownsProject) {
      return `This worker's project is no longer on this Bot's project list, so its secrets approvals cannot be accepted.`;
    }
  }
  const asked = (bot.botConfig.approvalQuestions ?? []).some(
    (open) => open.threadId === command.threadId && open.requestId === command.requestId,
  );
  if (
    isAccept &&
    command.commandId.startsWith(`${BOT_APPROVAL_PREFIX}${encodeURIComponent(botId)}:authority:`) &&
    bot.botConfig.actsForMe !== true
  ) {
    return renderOwnerText("{{Owner}} turned off Acts for me before this approval was accepted.");
  }
  if (isAccept && asked) {
    return renderOwnerText(
      "The Bot asked {{owner}} about this approval, so only {{they}} can accept it.",
    );
  }
  // the owner's rules may have changed while they were checked: an accept stands only under the set
  // it was decided with. One decided before any rule existed carries no stamp.
  const rules = bot.botConfig.approvalRules ?? [];
  const stamp = approvalRulesStampOf(command.commandId, botId);
  if (
    isAccept &&
    (stamp === undefined ? rules.length > 0 : stamp !== nukoApprovalRulesStamp(rules))
  ) {
    return renderOwnerText(
      "{{Owner}} changed {{their}} approval rules before this was applied. List the approvals again.",
    );
  }
  return null;
});

/**
 * One lock, check to commit, for every command that changes the chain or a Bot's workers, and for
 * a Bot's answer to a worker's approval: a moved worker or a request handed to the owner cannot be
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
    if (!nukoIsBot(thread)) return;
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

export const nukoIsStaleMessagedUpdate = (
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  command: Pick<MetadataUpdate, "botMessagedAt">,
): boolean => {
  const incoming = command.botMessagedAt;
  const existing = thread.botConfig?.messagedAt;
  if (incoming === undefined || existing === undefined) return false;
  const existingMs = Date.parse(existing);
  const incomingMs = Date.parse(incoming);
  return !Number.isNaN(existingMs) && !Number.isNaN(incomingMs) && existingMs > incomingMs;
};

/** The botConfig a checked update leaves; nothing when the command touches no Nuko field. */
export const nukoBotConfigPatch = (
  thread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage">,
  command: MetadataUpdate,
): { readonly botConfig?: ThreadBotConfig } => {
  if (!nukoIsBot(thread, true)) return {};
  const patch = nukoChainOrApprovalPatch(thread, command);
  // A Bot's title changes only to a name the owner gave: his rename, or the Bot setting the name he
  // told it. Renames carry only the title, so no avatar or mute change is dropped here.
  if (command.title === undefined || thread.botConfig.named === true) return patch;
  return { botConfig: { ...(patch.botConfig ?? thread.botConfig), named: true } };
};

const nukoChainOrApprovalPatch = (
  thread: Pick<OrchestrationV2AppThread, "lineage"> & { readonly botConfig: ThreadBotConfig },
  command: MetadataUpdate,
): { readonly botConfig?: ThreadBotConfig } => {
  if (command.nukoBotChain !== undefined) {
    const staleMessaged = nukoIsStaleMessagedUpdate(thread, command);
    const chainUpdate = staleMessaged
      ? (() => {
          const {
            messagedKind: _k,
            messagedListOnly: _l,
            messagedPriority: _p,
            messagePreview: _m,
            ...rest
          } = command.nukoBotChain;
          return rest;
        })()
      : command.nukoBotChain;
    return {
      // The check lets only `messagedAt` arrive with a Nuko change, so it is kept here unless a
      // newer `messagedAt` was already stamped concurrently under the thread lock.
      botConfig: applyNukoBotChainUpdate(
        command.botMessagedAt === undefined || staleMessaged
          ? thread.botConfig
          : { ...thread.botConfig, messagedAt: command.botMessagedAt },
        chainUpdate,
      ),
    };
  }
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

/** What t3_bot_memory_read adds: the Bot's own name and title, its place in the chain, projects and goals. */
export const NukoMemoryReadFields = {
  actsForMe: Schema.optional(Schema.Literal(true)),
  /** Your own name. */
  name: Schema.optional(Schema.String),
  /** The owner gave you `name` when he created you: keep it. */
  named: Schema.optional(Schema.Literal(true)),
  /** The owner picked your look when he created you: keep it. */
  avatarPicked: Schema.optional(Schema.Literal(true)),
  title: Schema.optional(Schema.String),
  chief: Schema.optional(Schema.Boolean),
  reportsTo: Schema.optional(ChainBot),
  reportsToYou: Schema.optional(Schema.Array(ChainBot)),
  /** Present only when this machine has no shared memory engine. */
  sharedMemory: Schema.optional(Schema.String),
  newBot: Schema.optional(Schema.String),
  ...NukoMemoryReadProjectFields,
  ...NukoMemoryReadGoalFields,
  /** Threads you started or handed work to that you still owe the owner a result for. */
  openWork: Schema.optional(Schema.Array(NukoOpenWorkItem)),
  /** Your open question cards waiting on the owner; close one with t3_bot_question_close if answered in chat or obsolete. */
  openQuestions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        questionId: NukoBotQuestionId,
        question: Schema.String,
        createdAt: IsoDateTime,
      }),
    ),
  ),
  /** Chief only: open decision cards of Bots reporting to you, answerable with t3_bot_question_answer (unless ownerOnly). */
  reportsOpenQuestions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        questionId: NukoBotQuestionId,
        botThreadId: ThreadId,
        botName: Schema.String,
        question: Schema.String,
        options: Schema.Array(NukoBotQuestionOption),
        multiSelect: Schema.optional(Schema.Boolean),
        ownerOnly: Schema.optional(Schema.Literal(true)),
        createdAt: IsoDateTime,
      }),
    ),
  ),
  /** The owner's voice: write anything they send as their own (mail drafts, messages) this way. */
  voice: Schema.optional(Schema.String),
  /** Shared map of service -> account -> machine -> browser/profile (`service-accounts` note). */
  serviceAccounts: Schema.optional(Schema.String),
  /** Recent memories retired automatically by owner-correction reconciliation; re-save with t3_bot_remember/t3_bot_share to undo. */
  recentAutoRetirements: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        memory: Schema.Literals(["own", "shared"]),
        text: Schema.String,
        reason: Schema.String,
        retiredAt: Schema.String,
      }),
    ),
  ),
  /** Your own skills, MCP servers and secrets by name. A worker gets only those you hand it. */
  tools: Schema.optional(
    Schema.Struct({
      skills: Schema.optional(Schema.Array(Schema.String)),
      mcpServers: Schema.optional(Schema.Array(Schema.String)),
      secrets: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
};

const chainBot = (bot: NukoNamedChainBot) => ({
  threadId: ThreadId.make(bot.id),
  name: bot.name,
  ...(bot.botConfig?.title === undefined ? {} : { title: bot.botConfig.title }),
});

/** The Bot's open items, without the ones it closed, which are shown only to the owner. */
const nukoMemoryReadOpenWork = (items: ReadonlyArray<NukoOpenWorkItem> | undefined) => {
  const open = items?.filter((item) => item.state !== "closed") ?? [];
  return open.length === 0 ? {} : { openWork: open };
};

export const NukoMemoryReadSection = Schema.Literals([
  "instructions",
  "notes",
  "watches",
  "bots",
  "voice",
  "serviceAccounts",
  "chain",
  "projects",
  "goals",
  "openWork",
  "tools",
  "openQuestions",
]);
export type NukoMemoryReadSection = typeof NukoMemoryReadSection.Type;

/** The calling Bot's title, whom it reports to, who reports to it, and the projects it looks after. */
export const nukoMemoryReadChain = Effect.fn("Nuko.memoryReadChain")(function* (
  threadId: ThreadId,
  bots: BotService.BotService["Service"],
  threads: ThreadManagementService.ThreadManagementService["Service"],
  sections?: ReadonlySet<NukoMemoryReadSection>,
  preferences?: string,
) {
  const want = (section: NukoMemoryReadSection) => sections === undefined || sections.has(section);
  const needsRoster = want("chain") || want("projects") || want("goals");
  const self = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (!nukoIsBot(self)) return {};
  const me = namedBot(self);
  let roster = [me];
  if (needsRoster) {
    const others = yield* bots.otherBots(threadId);
    const shells = yield* Effect.forEach(
      others,
      ({ threadId: id }) => threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
      { concurrency: 8 },
    );
    roster = [
      me,
      ...shells
        .filter((shell) => nukoIsBot(shell))
        .filter((shell) => shell.archivedAt === null && shell.deletedAt === null)
        .map(namedBot),
    ];
  }
  const manager = want("chain") ? nukoReportsTo(me, roster) : undefined;
  const reports = want("chain") ? nukoDirectReports(me, roster) : [];
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const voice = want("voice") ? yield* nukoReadVoice() : undefined;
  const serviceAccountsNote = want("serviceAccounts")
    ? yield* nukoReadServiceAccountsNote()
    : undefined;
  const autoRetirements = want("chain") ? getRecentAutoRetirements(threadId) : [];
  return {
    // Whatever sections were asked for, so a notes-only read still learns memory is off.
    ...(yield* nukoMemoryOffNotice(threadId, threads)),
    ...(yield* nukoNewBotNote(threadId, preferences, threads)),
    ...(voice === undefined ? {} : { voice }),
    ...(serviceAccountsNote === undefined ? {} : { serviceAccounts: serviceAccountsNote.body }),
    ...(autoRetirements.length === 0 ? {} : { recentAutoRetirements: autoRetirements }),
    ...(want("chain")
      ? {
          name: me.name,
          ...(me.botConfig?.named === true ? { named: true as const } : {}),
          ...(me.botConfig?.avatarPicked === true ? { avatarPicked: true as const } : {}),
          ...(me.botConfig?.title === undefined ? {} : { title: me.botConfig.title }),
          ...(nukoChief(roster)?.id === me.id ? { chief: true } : {}),
          ...(manager === undefined ? {} : { reportsTo: chainBot(manager) }),
          ...(reports.length === 0 ? {} : { reportsToYou: reports.map(chainBot) }),
          ...(me.botConfig?.actsForMe === true ? { actsForMe: true as const } : {}),
        }
      : {}),
    ...(want("projects") ? yield* nukoMemoryReadProjects(me, roster, scope.environmentId) : {}),
    ...(want("goals") ? nukoMemoryReadGoals(me, roster) : {}),
    ...(want("openWork") ? nukoMemoryReadOpenWork(me.botConfig?.openWork) : {}),
    ...(want("tools") ? nukoMemoryReadTools(self.botConfig.tools) : {}),
  };
});

export const nukoNewBotNote = Effect.fn("Nuko.newBotNote")(function* (
  threadId: ThreadId,
  preferences: string | undefined,
  threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadShell">,
) {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (preferences?.trim() !== "" || thread?.threadId !== threadId) return {};
  const self = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (!nukoIsBot(self)) return {};
  return {
    newBot: renderOwnerText(
      [
        "You are new here, and your chat opened by asking {{owner}} what to look after. Save the job {{they}} {{verb:gives|give}} you with t3_bot_preferences_append.",
        ...(self.botConfig.avatarPicked === true
          ? ["{{Owner}} picked your avatar, so keep it."]
          : ["Pick an avatar that fits it with t3_bot_avatar_set."]),
        ...(self.botConfig.named === true
          ? ["{{Owner}} gave you your name, so keep it."]
          : ["In the same reply, ask {{them}} what to call you."]),
      ].join(" "),
    ),
  };
});

/** The Bot's own names, which it hands to a worker by name in `t3_thread_launch`'s `botTools`. */
const nukoMemoryReadTools = (tools: NukoBotTools | undefined) => {
  const skills = (tools?.skills ?? []).map((ref) => ref.name);
  const mcpServers = (tools?.mcpServers ?? []).map((ref) => ref.name);
  const secrets = tools?.secrets ?? [];
  return skills.length + mcpServers.length + secrets.length === 0
    ? {}
    : {
        tools: {
          ...(skills.length === 0 ? {} : { skills }),
          ...(mcpServers.length === 0 ? {} : { mcpServers }),
          ...(secrets.length === 0 ? {} : { secrets }),
        },
      };
};
