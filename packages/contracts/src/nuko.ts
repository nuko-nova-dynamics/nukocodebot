import * as Schema from "effect/Schema";

import {
  ASSISTANT_CITATION_HREF_PREFIX,
  ASSISTANT_CITATION_LINK_PATTERN,
  parseAssistantCitationHref,
} from "./assistantCitations.ts";
import {
  EnvironmentId,
  IsoDateTime,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  NUKO_BOT_PROJECTS_MAX,
  NukoBotProject,
  nukoBotProjectsAfter,
  nukoSameProject,
} from "./nuko/botProjects.ts";
import {
  NukoBotGoal,
  NukoBotGoalChange,
  NukoBotGoalId,
  nukoBotGoalsAfter,
} from "./nuko/botGoals.ts";
import {
  type NukoApprovalLapse,
  type NukoApprovalRule,
  NukoApprovalRulesFields,
  NukoApprovalRulesUpdateFields,
  nukoApprovalLapsesAfter,
  nukoApprovalRulesAfter,
} from "./nuko/approvalRules.ts";
import {
  NukoBotMessagePriority,
  NukoBotNotifications,
  nukoNotificationsRefusal,
} from "./nuko/notifications.ts";
import {
  NukoBotTools,
  nukoBotToolsAfter,
  NukoBotToolsChange,
  nukoBotToolsEmpty,
  NukoBotToolsNeedYou,
  nukoBotToolsRefusal,
} from "./nuko/botTools.ts";
import { type NukoOpenWorkItem, NukoOpenWorkList } from "./nuko/openWork.ts";
import { NukoBotOnBackup } from "./nuko/backupModel.ts";
import { ModelSelection } from "./modelSelection.ts";

export * from "./nuko/approvalRules.ts";
export * from "./nuko/backupModel.ts";
export * from "./nuko/botGoals.ts";
export * from "./nuko/botProjects.ts";
export * from "./nuko/botTools.ts";
export * from "./nuko/menuBar.ts";
export * from "./nuko/notifications.ts";
export * from "./nuko/openWork.ts";
export * from "./nuko/toolText.ts";

export const NUKO_BOT_TITLE_MAX_CHARS = 80;
const NUKO_BOT_MESSAGE_PREVIEW_MAX_CHARS = 140;

/** One plain line from the start of what a Bot last told the owner, for lists of Bots. */
export const NukoBotMessagePreview = TrimmedNonEmptyString.check(
  Schema.isMaxLength(NUKO_BOT_MESSAGE_PREVIEW_MAX_CHARS),
);

const FENCED_CODE_BLOCK_PATTERN =
  /(?:^|\r?\n)[ \t]{0,3}(?:(`{3,})[^\r\n]*(?:\r?\n(?:[\s\S]*?\r?\n)?[ \t]{0,3}\1`*[ \t]*(?=\r?\n|$)|[\s\S]*$)|(~{3,})[^\r\n]*(?:\r?\n(?:[\s\S]*?\r?\n)?[ \t]{0,3}\2~*[ \t]*(?=\r?\n|$)|[\s\S]*$))/g;

function stripFencedCodeBlocks(text: string): string {
  return text.replace(FENCED_CODE_BLOCK_PATTERN, " ");
}

function expandAssistantCitationLinksForPreview(text: string): string {
  if (!text.includes(ASSISTANT_CITATION_HREF_PREFIX)) return text;
  return text.replace(ASSISTANT_CITATION_LINK_PATTERN, (source, href: string) => {
    const citation = parseAssistantCitationHref(href);
    if (citation === null) return source;
    return citation.comment?.trim() || citation.text.trim();
  });
}

/** A Bot's message as the words a preview is cut from: markdown and code blocks removed. */
export function nukoBotMessagePlainText(text: string): string {
  return stripFencedCodeBlocks(expandAssistantCitationLinksForPreview(stripFencedCodeBlocks(text)))
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The preview of a Bot's message: markdown reduced to its words, cut at a word. Null when empty. */
export function nukoBotMessagePreview(text: string): string | null {
  const plain = nukoBotMessagePlainText(text);
  if (plain === "") return null;
  if (plain.length <= NUKO_BOT_MESSAGE_PREVIEW_MAX_CHARS) return plain;
  // A cut inside an emoji leaves half of it, which renders as a broken character.
  const cut = plain
    .slice(0, NUKO_BOT_MESSAGE_PREVIEW_MAX_CHARS - 1)
    .replace(/[\uD800-\uDBFF]$/, "");
  const space = cut.lastIndexOf(" ");
  return `${(space > NUKO_BOT_MESSAGE_PREVIEW_MAX_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The latest progress line of a Bot's turn, for a hover on its sidebar entry. It belongs to
 * `runId` and means nothing once that run is no longer the Bot's active one.
 */
export const NukoBotProgress = Schema.Struct({
  runId: RunId,
  text: NukoBotMessagePreview,
});
export type NukoBotProgress = typeof NukoBotProgress.Type;

/**
 * The newest line the Bot's chat shows, whoever wrote it and whether or not its turn ended:
 * the owner's or another agent's message, a steer included, what the Bot sent with `send_to_user`,
 * or a turn's final reply. Its time is the line's own. A list of Bots shows it. No `text` when
 * the line looked like it held a secret.
 */
export const NukoBotChatLine = Schema.Struct({
  at: IsoDateTime,
  text: Schema.optional(NukoBotMessagePreview),
  /** The owner wrote it. */
  byUser: Schema.optional(Schema.Literal(true)),
});
export type NukoBotChatLine = typeof NukoBotChatLine.Type;

/** The newest line of a Bot's chat a list shows: its time, its start, and whether the owner wrote it. */
export interface NukoBotLatestLine {
  readonly at: string;
  readonly text: string | undefined;
  readonly byUser: boolean;
}

/**
 * The chat's newest line: `chatLine`, which the server keeps current from both sides, or for a Bot
 * written before it existed, the last message a run's end stamped (`messagedAt`). That stamp is
 * the run's end, not the message's time, so it never outranks `chatLine`. Undefined when the Bot
 * has told the owner nothing and he wrote nothing.
 */
export function nukoBotLatestLine(
  config:
    | {
        readonly messagedAt?: string | undefined;
        readonly messagePreview?: string | undefined;
        readonly chatLine?: NukoBotChatLine | undefined;
      }
    | null
    | undefined,
): NukoBotLatestLine | undefined {
  const messaged =
    config?.messagedAt === undefined
      ? undefined
      : { at: config.messagedAt, text: config.messagePreview, byUser: false };
  const line = config?.chatLine;
  if (line === undefined) return messaged;
  return { at: line.at, text: line.text, byUser: line.byUser === true };
}

/** A label the owner gives a Bot, such as "Head of security". It carries no built-in powers. */
export const NukoBotTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(NUKO_BOT_TITLE_MAX_CHARS),
);

/**
 * Nuko's reporting chain, kept on a Bot's config. Every field is optional, so an upstream Bot has
 * none of them and reads the same. Reporting is its own relation, apart from worker grouping.
 */
export const NukoBotChainFields = {
  actsForMe: Schema.optional(Schema.Literal(true)),
  /** The owner gave the Bot its name when he created it, so it keeps that name. */
  named: Schema.optional(Schema.Literal(true)),
  /** The owner picked the Bot's look when he created it, so it keeps that look. */
  avatarPicked: Schema.optional(Schema.Literal(true)),
  /** The Bot this one reports to. Absent: it reports to the chief, if there is one. */
  reportsTo: Schema.optional(ThreadId),
  title: Schema.optional(NukoBotTitle),
  /** The one Bot at the top. It reports to no one. */
  chief: Schema.optional(Schema.Literal(true)),
  /** What reaches the owner from this Bot and how. Absent: everything as before these settings. */
  notifications: Schema.optional(NukoBotNotifications),
  /** Set with `messagedAt` when that message reported a failed night. */
  messagedKind: Schema.optional(Schema.Literal("failedNight")),
  /** Set with `messagedAt` when that message came from a heartbeat and only goes on the list. */
  messagedListOnly: Schema.optional(Schema.Literal(true)),
  /** Set with `messagedAt`: the Bot flagged that message urgent, or it answered the owner's own message. */
  messagedPriority: Schema.optional(NukoBotMessagePriority),
  /** Set with `messagedAt`: the start of that message, so a list of Bots can show it. */
  messagePreview: Schema.optional(NukoBotMessagePreview),
  /** The projects it looks after. Absent: none, and the Bot behaves as one without a list. */
  projects: Schema.optional(Schema.Array(NukoBotProject)),
  /**
   * The project on the Bot's own machine whose folder its turns run in, so it reads the project's
   * repos and instructions directly. Absent, or not on this machine: a scratch folder.
   */
  homeProject: Schema.optional(NukoBotProject),
  /** Its standing goals and the few it settled last. Absent: none. */
  goals: Schema.optional(Schema.Array(NukoBotGoal)),
  /** Names of its own skills, MCP servers and secrets, found on the machine its session runs on. */
  tools: Schema.optional(NukoBotTools),
  /** Only the server sets it: what the Bot's running turn last said it is doing. */
  progress: Schema.optional(NukoBotProgress),
  /** Only the server sets it: the newest line its chat shows. */
  chatLine: Schema.optional(NukoBotChatLine),
  /** Only the server sets it: the threads the Bot owes the owner a result for. */
  openWork: Schema.optional(NukoOpenWorkList),
  /** Only the server sets it: open items left off `openWork` for room. */
  openWorkHidden: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  /** The model a turn retries on once when the Bot's provider or model fails. Absent: none. */
  backupModel: Schema.optional(ModelSelection),
  /** Only the server sets it: the Bot is on its backup model until its main one answers again. */
  onBackup: Schema.optional(NukoBotOnBackup),
  /** Only the server sets it: some of its own skills or tools need the user. */
  toolsNeedYou: Schema.optional(NukoBotToolsNeedYou),
  /** the owner's plain-English approval rules, and approvals that lapsed unanswered. */
  ...NukoApprovalRulesFields,
};

/**
 * A change to a Bot's place in the chain: an absent field stays, null clears it. `addProject` and
 * `removeProject` change one entry of its projects, so two edits at once cannot undo each other.
 */
export const NukoBotChainUpdate = Schema.Struct({
  actsForMe: Schema.optional(Schema.Boolean),
  reportsTo: Schema.optional(Schema.NullOr(ThreadId)),
  title: Schema.optional(Schema.NullOr(NukoBotTitle)),
  chief: Schema.optional(Schema.Boolean),
  /** Replaces all of the Bot's notification settings; null restores the defaults. */
  notifications: Schema.optional(Schema.NullOr(NukoBotNotifications)),
  /** Only the server sets it, together with `messagedAt`. */
  messagedKind: Schema.optional(Schema.NullOr(Schema.Literal("failedNight"))),
  /** Only the server sets it, together with `messagedAt`. */
  messagedListOnly: Schema.optional(Schema.NullOr(Schema.Literal(true))),
  /** Only the server sets it, together with `messagedAt`. */
  messagedPriority: Schema.optional(Schema.NullOr(NukoBotMessagePriority)),
  /** Only the server sets it, together with `messagedAt` (or with `replaceMessagePreviewIfAt`). */
  messagePreview: Schema.optional(Schema.NullOr(NukoBotMessagePreview)),
  /** Only the server sets it, with `messagePreview`: applies only while `messagedAt` still matches. Not stored. */
  replaceMessagePreviewIfAt: Schema.optional(IsoDateTime),
  addProject: Schema.optional(NukoBotProject),
  removeProject: Schema.optional(NukoBotProject),
  /** Sets the Bot's home project; null takes it back to a scratch folder. */
  homeProject: Schema.optional(Schema.NullOr(NukoBotProject)),
  /**
   * Only the server sets it: the home project was deleted or its folders changed, or one of the
   * Bot's tools was tried again. Ends its provider sessions; not stored.
   */
  homeMoved: Schema.optional(Schema.Literal(true)),
  /** Each changes one goal, so two edits at once cannot undo each other. */
  addGoal: Schema.optional(NukoBotGoal),
  changeGoal: Schema.optional(NukoBotGoalChange),
  removeGoal: Schema.optional(NukoBotGoalId),
  /** Replaces its skills, MCP servers and secrets; null or an empty set clears them. */
  tools: Schema.optional(Schema.NullOr(NukoBotTools)),
  /** With `tools`: the saved set the change was made on; refused if it changed. Not stored. */
  toolsBase: Schema.optional(Schema.NullOr(NukoBotTools)),
  /**
   * Removes and adds names on the set saved when the command applies, so two changes at once
   * cannot undo each other. Wins over `tools` and `toolsBase`, which a client also sends so an
   * older server, which drops this field, still saves the edit. Not stored.
   */
  toolsChange: Schema.optional(NukoBotToolsChange),
  /** Only the server sets it, on its own. */
  progress: Schema.optional(Schema.NullOr(NukoBotProgress)),
  /** Only the server sets it, on its own (or with `replaceChatLineIfAt`). */
  chatLine: Schema.optional(Schema.NullOr(NukoBotChatLine)),
  /** Only the server sets it, with `chatLine`: replaces only while `chatLine.at` still matches. Not stored. */
  replaceChatLineIfAt: Schema.optional(IsoDateTime),
  /** Only the server sets it, on its own. Replaces the whole list; null or empty clears it. */
  openWork: Schema.optional(Schema.NullOr(NukoOpenWorkList)),
  /** Only the server sets it, with `openWork`; null or 0 clears it. */
  openWorkHidden: Schema.optional(Schema.NullOr(Schema.Int)),
  /** Sets the Bot's backup model; null turns it off. */
  backupModel: Schema.optional(Schema.NullOr(ModelSelection)),
  /** Only the server sets it, on its own. */
  onBackup: Schema.optional(Schema.NullOr(NukoBotOnBackup)),
  /** Only the server sets it, on its own; null clears it. */
  toolsNeedYou: Schema.optional(Schema.NullOr(NukoBotToolsNeedYou)),
  /** Each changes one approval rule or lapse notice, so two edits at once cannot undo each other. */
  ...NukoApprovalRulesUpdateFields,
});
export type NukoBotChainUpdate = typeof NukoBotChainUpdate.Type;

export interface NukoChainConfig {
  readonly actsForMe?: true | undefined;
  readonly named?: true | undefined;
  readonly avatarPicked?: true | undefined;
  readonly reportsTo?: string | undefined;
  readonly title?: string | undefined;
  readonly chief?: true | undefined;
  readonly notifications?: NukoBotNotifications | undefined;
  readonly messagedAt?: string | undefined;
  readonly messagedKind?: "failedNight" | undefined;
  readonly messagedListOnly?: true | undefined;
  readonly messagedPriority?: NukoBotMessagePriority | undefined;
  readonly messagePreview?: string | undefined;
  readonly projects?: ReadonlyArray<NukoBotProject> | undefined;
  readonly homeProject?: NukoBotProject | undefined;
  readonly goals?: ReadonlyArray<NukoBotGoal> | undefined;
  readonly tools?: NukoBotTools | undefined;
  readonly progress?: NukoBotProgress | undefined;
  readonly chatLine?: NukoBotChatLine | undefined;
  readonly openWork?: ReadonlyArray<NukoOpenWorkItem> | undefined;
  readonly openWorkHidden?: number | undefined;
  readonly backupModel?: ModelSelection | undefined;
  readonly onBackup?: NukoBotOnBackup | undefined;
  readonly toolsNeedYou?: NukoBotToolsNeedYou | undefined;
  readonly approvalRules?: ReadonlyArray<NukoApprovalRule> | undefined;
  readonly approvalLapses?: ReadonlyArray<NukoApprovalLapse> | undefined;
}

export interface NukoBotCandidate<C extends object = object> {
  readonly botConfig?: C | null | undefined;
  readonly lineage: { readonly parentThreadId: string | null };
}

export function nukoIsBot<C extends object>(
  thread: NukoBotCandidate<C> | null | undefined,
  includeStandby = false,
): thread is NukoBotCandidate<C> & { readonly botConfig: C } {
  return (
    thread?.botConfig != null &&
    thread.lineage.parentThreadId === null &&
    (includeStandby ||
      !("standbyOf" in thread.botConfig) ||
      thread.botConfig.standbyOf === undefined)
  );
}

export interface NukoChainBot extends NukoBotCandidate<NukoChainConfig> {
  readonly id: string;
}

export function nukoChief<T extends NukoChainBot>(bots: ReadonlyArray<T>): T | undefined {
  return bots.find((bot) => nukoIsBot(bot) && bot.botConfig.chief === true);
}

/**
 * Whom a Bot reports to among `bots`: the Bot it names when that one is listed, otherwise the
 * chief. The chief reports to no one, and with no chief an unassigned Bot reports to no one.
 */
export function nukoReportsTo<T extends NukoChainBot>(
  bot: NukoChainBot,
  bots: ReadonlyArray<T>,
): T | undefined {
  if (!nukoIsBot(bot) || bot.botConfig.chief === true) return undefined;
  const named = bot.botConfig?.reportsTo;
  const explicit =
    named === undefined ? undefined : bots.find((other) => other.id === named && nukoIsBot(other));
  if (explicit !== undefined && explicit.id !== bot.id) return explicit;
  const chief = nukoChief(bots);
  return chief === undefined || chief.id === bot.id ? undefined : chief;
}

export function nukoDirectReports<T extends NukoChainBot>(
  bot: NukoChainBot,
  bots: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return bots.filter((other) => other.id !== bot.id && nukoReportsTo(other, bots)?.id === bot.id);
}

/** Whether `botId` reports to `managerId` among `bots`, directly or through others. */
export function nukoReportsUpTo<T extends NukoChainBot>(
  botId: string,
  managerId: string,
  bots: ReadonlyArray<T>,
): boolean {
  let current = bots.find((bot) => bot.id === botId);
  for (let step = 0; current !== undefined && step < bots.length; step += 1) {
    const manager = nukoReportsTo(current, bots);
    if (manager?.id === managerId) return true;
    current = manager;
  }
  return false;
}

export interface NukoBotTreeEntry<T> {
  readonly bot: T;
  /** 0 for a Bot that reports to no one listed. */
  readonly depth: number;
}

/**
 * Bots in tree order: each Bot, then those who report to it. Siblings keep their input order.
 * A cycle in stored data cannot hide a Bot: what the walk misses is listed at the top level.
 */
export function nukoBotTree<T extends NukoChainBot>(
  candidates: ReadonlyArray<T>,
): ReadonlyArray<NukoBotTreeEntry<T>> {
  const bots = candidates.filter((bot) => nukoIsBot(bot));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const bot of bots) {
    const manager = nukoReportsTo(bot, bots);
    if (manager === undefined) {
      roots.push(bot);
      continue;
    }
    const list = children.get(manager.id);
    if (list === undefined) children.set(manager.id, [bot]);
    else list.push(bot);
  }
  const entries: Array<NukoBotTreeEntry<T>> = [];
  const seen = new Set<string>();
  const visit = (bot: T, depth: number) => {
    if (seen.has(bot.id)) return;
    seen.add(bot.id);
    entries.push({ bot, depth });
    for (const child of children.get(bot.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  for (const bot of bots) visit(bot, 0);
  return entries;
}

export interface NukoNamedChainBot extends NukoChainBot {
  readonly name: string;
}

/** The config a Bot has after `update`. Fields set to null or false are removed, not kept empty. */
export function applyNukoBotChainUpdate<C extends NukoChainConfig>(
  config: C,
  update: NukoBotChainUpdate,
): C {
  const {
    actsForMe: oldActsForMe,
    reportsTo: oldReportsTo,
    title: oldTitle,
    chief: oldChief,
    notifications: oldNotifications,
    messagedKind: oldMessagedKind,
    messagedListOnly: oldMessagedListOnly,
    messagedPriority: oldMessagedPriority,
    messagePreview: oldMessagePreview,
    projects: oldProjects,
    homeProject: oldHomeProject,
    goals: oldGoals,
    tools: oldTools,
    progress: oldProgress,
    chatLine: oldChatLine,
    openWork: oldOpenWork,
    openWorkHidden: oldOpenWorkHidden,
    backupModel: oldBackupModel,
    onBackup: oldOnBackup,
    toolsNeedYou: oldToolsNeedYou,
    approvalRules: oldApprovalRules,
    approvalLapses: oldApprovalLapses,
    ...rest
  } = config;
  const approvalRules = nukoApprovalRulesAfter(oldApprovalRules, update);
  const approvalLapses = nukoApprovalLapsesAfter(oldApprovalLapses, update);
  const chief = update.chief === undefined ? oldChief : update.chief ? true : undefined;
  const reportsTo =
    chief === true ? undefined : update.reportsTo === undefined ? oldReportsTo : update.reportsTo;
  const title = update.title === undefined ? oldTitle : update.title;
  const notifications =
    update.notifications === undefined ? oldNotifications : update.notifications;
  const messagedKind = update.messagedKind === undefined ? oldMessagedKind : update.messagedKind;
  const messagedListOnly =
    update.messagedListOnly === undefined ? oldMessagedListOnly : update.messagedListOnly;
  const messagedPriority =
    update.messagedPriority === undefined ? oldMessagedPriority : update.messagedPriority;
  const messagePreview =
    update.messagePreview === undefined
      ? oldMessagePreview
      : update.replaceMessagePreviewIfAt !== undefined
        ? config.messagedAt === update.replaceMessagePreviewIfAt
          ? update.messagePreview
          : oldMessagePreview
        : update.messagePreview;
  const progress = update.progress === undefined ? oldProgress : update.progress;
  // Writes can arrive out of order (a late event, a run's end), so an older line never replaces a newer one,
  // unless the server performs a conditional repair matching the exact stored timestamp.
  const chatLine =
    update.chatLine === undefined
      ? oldChatLine
      : update.replaceChatLineIfAt !== undefined
        ? oldChatLine?.at === update.replaceChatLineIfAt
          ? update.chatLine
          : oldChatLine
        : update.chatLine !== null &&
            oldChatLine !== undefined &&
            Date.parse(update.chatLine.at) < Date.parse(oldChatLine.at)
          ? oldChatLine
          : update.chatLine;
  const openWork = update.openWork === undefined ? oldOpenWork : update.openWork;
  const openWorkHidden =
    update.openWorkHidden === undefined ? oldOpenWorkHidden : update.openWorkHidden;
  const toolsNeedYou = update.toolsNeedYou === undefined ? oldToolsNeedYou : update.toolsNeedYou;
  const homeProject = update.homeProject === undefined ? oldHomeProject : update.homeProject;
  const tools =
    update.toolsChange !== undefined
      ? nukoBotToolsAfter(oldTools, update.toolsChange)
      : update.tools === undefined
        ? oldTools
        : update.tools;
  const backupModel = update.backupModel === undefined ? oldBackupModel : update.backupModel;
  const onBackup = update.onBackup === undefined ? oldOnBackup : update.onBackup;
  const projects = nukoBotProjectsAfter(oldProjects, {
    add: update.addProject,
    remove: update.removeProject,
  });
  const goals = nukoBotGoalsAfter(oldGoals, {
    add: update.addGoal,
    change: update.changeGoal,
    remove: update.removeGoal,
  });
  return {
    ...rest,
    ...(reportsTo == null ? {} : { reportsTo }),
    ...(title == null ? {} : { title }),
    ...(chief === true ? { chief } : {}),
    ...((update.actsForMe ?? oldActsForMe) === true ? { actsForMe: true } : {}),
    ...(notifications == null ? {} : { notifications }),
    ...(messagedKind == null ? {} : { messagedKind }),
    ...(messagedListOnly == null ? {} : { messagedListOnly }),
    ...(messagedPriority == null ? {} : { messagedPriority }),
    ...(messagePreview == null ? {} : { messagePreview }),
    ...(projects.length === 0 ? {} : { projects }),
    ...(homeProject == null ? {} : { homeProject }),
    ...(goals.length === 0 ? {} : { goals }),
    ...(tools == null || nukoBotToolsEmpty(tools) ? {} : { tools }),
    ...(progress == null ? {} : { progress }),
    ...(chatLine == null ? {} : { chatLine }),
    ...(openWork == null || openWork.length === 0 ? {} : { openWork }),
    ...(openWorkHidden == null || openWorkHidden <= 0 ? {} : { openWorkHidden }),
    ...(backupModel == null ? {} : { backupModel }),
    ...(onBackup == null ? {} : { onBackup }),
    ...(toolsNeedYou == null ? {} : { toolsNeedYou }),
    ...(approvalRules.length === 0 ? {} : { approvalRules }),
    ...(approvalLapses.length === 0 ? {} : { approvalLapses }),
  } as unknown as C;
}

/** Why `update` cannot apply to the Bot `botId` among the live `bots`, or null when it can. */
export function nukoBotChainRefusal(input: {
  readonly botId: string;
  readonly update: NukoBotChainUpdate;
  readonly bots: ReadonlyArray<NukoNamedChainBot>;
}): string | null {
  const bot = input.bots.find((candidate) => candidate.id === input.botId);
  if (!nukoIsBot(bot)) return `Thread ${input.botId} is not a live Bot.`;
  const notificationsRefusal = nukoNotificationsRefusal(input.update.notifications);
  if (notificationsRefusal !== null) return notificationsRefusal;
  const toolsRefusal = input.update.tools == null ? null : nukoBotToolsRefusal(input.update.tools);
  if (toolsRefusal !== null) return toolsRefusal;
  const updated = { ...bot, botConfig: applyNukoBotChainUpdate(bot.botConfig, input.update) };
  if (input.update.chief === true) {
    const other = nukoChief(input.bots.filter((candidate) => candidate.id !== bot.id));
    if (other !== undefined) return `${other.name} is the chief already. Unmark it first.`;
  }
  const added = input.update.addProject;
  const listed = bot.botConfig.projects ?? [];
  if (
    added !== undefined &&
    listed.length >= NUKO_BOT_PROJECTS_MAX &&
    !listed.some((project) => nukoSameProject(project, added))
  ) {
    return `${bot.name} already looks after ${NUKO_BOT_PROJECTS_MAX} projects. Remove one first.`;
  }
  const target = input.update.reportsTo;
  if (target == null) return null;
  if (target === bot.id) return "A Bot cannot report to itself.";
  if (updated.botConfig.chief === true) return "The chief reports to no one.";
  const manager = input.bots.find((candidate) => candidate.id === target);
  if (!nukoIsBot(manager)) return `Thread ${target} is not a live Bot, so no Bot can report to it.`;
  const after = input.bots.map((candidate) => (candidate.id === bot.id ? updated : candidate));
  let current: NukoNamedChainBot | undefined = manager;
  for (let step = 0; current !== undefined && step <= after.length; step += 1) {
    if (current.id === bot.id) {
      return `${manager.name} already reports to ${bot.name}, so ${bot.name} cannot report to ${manager.name}.`;
    }
    current = nukoReportsTo(current, after);
  }
  return null;
}

/** A new Bot's place in the chain, given when it is created so its first turn already sees it. */
export const NukoBotCreateChain = Schema.Struct({
  named: Schema.optional(Schema.Literal(true)),
  avatarPicked: Schema.optional(Schema.Literal(true)),
  reportsTo: Schema.optional(ThreadId),
  title: Schema.optional(NukoBotTitle),
  /** Must be a project on the machine the Bot is created on. */
  homeProject: Schema.optional(NukoBotProject),
  tools: Schema.optional(NukoBotTools),
});
export type NukoBotCreateChain = typeof NukoBotCreateChain.Type;

/** The chain fields of a Bot config given at creation, as the update that would set them. */
export function nukoChainOfConfig(config: NukoChainConfig): NukoBotChainUpdate | null {
  if (config.reportsTo === undefined && config.title === undefined && config.chief !== true)
    return null;
  return {
    ...(config.reportsTo === undefined ? {} : { reportsTo: config.reportsTo as ThreadId }),
    ...(config.title === undefined ? {} : { title: config.title }),
    ...(config.chief === true ? { chief: true } : {}),
  };
}

/**
 * What a Bot restored from the archive must give up so the chain stays whole: its chief marker
 * when another live Bot is chief, and whom it reports to when that Bot is gone or would close a
 * cycle. Null when it keeps everything. `bots` are the live Bots, the restored one included.
 */
export function nukoRestoreRepair(
  botId: string,
  bots: ReadonlyArray<NukoChainBot>,
): NukoBotChainUpdate | null {
  const bot = bots.find((candidate) => candidate.id === botId);
  if (!nukoIsBot(bot)) return null;
  const repair: { chief?: boolean; reportsTo?: null } = {};
  if (
    bot.botConfig.chief === true &&
    nukoChief(bots.filter((other) => other.id !== botId)) !== undefined
  ) {
    repair.chief = false;
  }
  const named = bot.botConfig.reportsTo;
  if (named !== undefined) {
    const manager = bots.find((candidate) => candidate.id === named && nukoIsBot(candidate));
    let closesCycle = false;
    let current: NukoChainBot | undefined = manager;
    for (let step = 0; current !== undefined && step <= bots.length; step += 1) {
      if (current.id === botId) {
        closesCycle = true;
        break;
      }
      current = nukoReportsTo(current, bots);
    }
    if (manager === undefined || closesCycle) repair.reportsTo = null;
  }
  return Object.keys(repair).length === 0 ? null : repair;
}

export const NUKO_APPROVAL_QUESTION_MAX_CHARS = 1_000;
/** A Bot keeps at most this many approval questions open for the owner; the oldest go first. */
export const NUKO_APPROVAL_QUESTIONS_MAX = 20;

/**
 * An approval of one of a Bot's workers that the Bot asked the owner about. The worker keeps waiting,
 * and the needs-the owner list shows the approval with the Bot's question until it is answered.
 */
export const NukoApprovalQuestion = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId),
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(NUKO_APPROVAL_QUESTION_MAX_CHARS)),
  askedAt: IsoDateTime,
});
export type NukoApprovalQuestion = typeof NukoApprovalQuestion.Type;

export const NukoSeenApproval = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId),
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  askedAt: IsoDateTime,
});
export type NukoSeenApproval = typeof NukoSeenApproval.Type;

export const nukoSeenApproval = (
  chat:
    | {
        readonly botConfig?:
          | { readonly approvalQuestions?: ReadonlyArray<NukoApprovalQuestion> | undefined }
          | null
          | undefined;
      }
    | null
    | undefined,
): NukoSeenApproval | undefined => {
  const [asked, ...more] = chat?.botConfig?.approvalQuestions ?? [];
  if (asked === undefined || more.length > 0) return undefined;
  const { question: _question, ...seen } = asked;
  return seen;
};

/** Optional on a Bot's config, so an upstream Bot has none and reads the same. */
export const NukoBotApprovalFields = {
  approvalQuestions: Schema.optional(
    Schema.Array(NukoApprovalQuestion).check(Schema.isMaxLength(NUKO_APPROVAL_QUESTIONS_MAX)),
  ),
};

/** The approval questions a Bot still has open. Replaces the list; empty clears it. */
export const NukoApprovalQuestionsUpdate = Schema.Array(NukoApprovalQuestion).check(
  Schema.isMaxLength(NUKO_APPROVAL_QUESTIONS_MAX),
);
