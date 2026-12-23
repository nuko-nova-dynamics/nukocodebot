import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { NukoBotApprovalFields, NukoBotChainFields, NukoBotCreateChain } from "./nuko.ts"; // nuko:
import { StandbyBotRef } from "./nuko/standbyChat.ts"; // nuko:

/**
 * A Bot is a coordinator thread: it keeps notes, leads the workers grouped under it, and is woken
 * when its workers or what it watches reaches a milestone.
 * Set when the thread is created; a thread never changes role mid-conversation.
 */
/** The avatar shapes a Bot can wear, drawn by `open-bot-avatar` on every client. */
const BOT_AVATAR_SHAPES = [
  "controller",
  "barbell",
  "mug",
  "lightbulb",
  "chat",
  "sprout",
  "watering-can",
  "book",
  "brain",
  "bull",
  "bunny",
  "camera",
  "cat",
  "cloud",
  "egg",
  "ghost",
  "magnifier",
  "paint-brush",
  "palette",
  "rocket",
  "shield",
  "star",
  "witch-hat",
] as const;
export const BotAvatarShape = Schema.Literals(BOT_AVATAR_SHAPES);
export type BotAvatarShape = typeof BotAvatarShape.Type;

/** A Bot's chosen avatar: a shape and a `#rrggbb` color. */
export const BotAvatarChoice = Schema.Struct({
  shape: BotAvatarShape,
  color: Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/i)),
});
export type BotAvatarChoice = typeof BotAvatarChoice.Type;

/** Each shape's own color, worn when a Bot has not chosen one. */
export const BOT_AVATAR_DEFAULT_COLORS: Readonly<Record<BotAvatarShape, string>> = {
  controller: "#ff6a1a",
  barbell: "#f2384b",
  mug: "#f4f4f4",
  lightbulb: "#f8a01c",
  chat: "#8b5cf6",
  sprout: "#1fbf68",
  "watering-can": "#14b3a5",
  book: "#a8693f",
  brain: "#ec4899",
  bull: "#f2384b",
  bunny: "#ec4899",
  camera: "#7a7a7a",
  cat: "#f8a01c",
  cloud: "#14b3a5",
  egg: "#f4f4f4",
  ghost: "#f4f4f4",
  magnifier: "#1f7cf2",
  "paint-brush": "#1fbf68",
  palette: "#a8693f",
  rocket: "#7a7a7a",
  shield: "#1f7cf2",
  star: "#ff6a1a",
  "witch-hat": "#8b5cf6",
};

/**
 * The avatar a Bot wears: the one it chose, else a shape picked from its thread id in its own
 * color, so every client and the iPhone's notifications draw the same one.
 */
export function botAvatarLook(threadId: string, choice?: BotAvatarChoice | null): BotAvatarChoice {
  if (choice != null && (BOT_AVATAR_SHAPES as ReadonlyArray<string>).includes(choice.shape))
    return choice;
  let hash = 0x811c9dc5;
  for (let index = 0; index < threadId.length; index++) {
    hash = Math.imul(hash ^ threadId.charCodeAt(index), 0x01000193);
  }
  const shape = BOT_AVATAR_SHAPES[(hash >>> 0) % BOT_AVATAR_SHAPES.length]!;
  return { shape, color: BOT_AVATAR_DEFAULT_COLORS[shape] };
}

/**
 * Set on a linked sender that is a Bot, so a client paired only to the receiving server can show it
 * as that Bot. Its name is the sender's `title`.
 */
export const NukoLinkedBot = Schema.Struct({
  avatar: Schema.optional(BotAvatarChoice),
});
export type NukoLinkedBot = typeof NukoLinkedBot.Type;

/** A Bot as a chat shows it: its name and avatar. */
export interface NukoBotIdentity {
  readonly threadId: ThreadId;
  readonly name: string;
  readonly avatar: BotAvatarChoice | null;
}

/** The Bot a linked sender says it is, or null when it does not say. */
export function nukoLinkedBotIdentity(sender: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly nukoBot?: NukoLinkedBot | undefined;
}): NukoBotIdentity | null {
  return sender.nukoBot === undefined
    ? null
    : { threadId: sender.threadId, name: sender.title, avatar: sender.nukoBot.avatar ?? null };
}

/**
 * Whether a message's sender is a Bot: its thread shell decides when this client has it, and
 * otherwise what its linked server said.
 */
export function nukoSenderBot(
  shell:
    | {
        readonly id: ThreadId;
        readonly title: string;
        readonly botConfig?: { readonly avatar?: BotAvatarChoice | undefined } | null | undefined;
      }
    | null
    | undefined,
  linked: NukoBotIdentity | null,
): NukoBotIdentity | null {
  if (shell == null) return linked;
  return shell.botConfig == null
    ? null
    : { threadId: shell.id, name: shell.title, avatar: shell.botConfig.avatar ?? null };
}

export const ThreadBotConfig = Schema.Struct({
  enabled: Schema.Literal(true),
  /** Worker threads surface only when they need input; their other updates stay quiet. */
  muteChildren: Schema.Boolean,
  /** Its chat opens with the Bot asking what to look after, and the user's reply is its first turn. */
  greets: Schema.optional(Schema.Literal(true)),
  /** Absent: the avatar is picked from the thread id. */
  avatar: Schema.optional(BotAvatarChoice),
  /**
   * When the Bot last told the user something. Turns the user did not start reach them only
   * through `send_to_user`, so a finished run alone is not news.
   */
  messagedAt: Schema.optional(IsoDateTime),
  ...NukoBotChainFields, // nuko:
  ...NukoBotApprovalFields, // nuko:
  standbyOf: Schema.optionalKey(StandbyBotRef), // nuko:
});
export type ThreadBotConfig = typeof ThreadBotConfig.Type;

const THREAD_MOVE_MESSAGE_ID = /^thread:import:[0-9a-f]+:continue$/;
const PRE_COMPACT_FLUSH_MESSAGE_PREFIX = "pre-compact-flush:";
const IDLE_COMPACT_MESSAGE_PREFIX = "idle-compact:";
const LIMIT_RESUME_MESSAGE_PREFIX = "limit-resume:";
const BACKUP_CONTINUATION_MESSAGE_PREFIX = "nuko-backup:";
const BOT_COMPACTION_COMMAND_TEXT = "/compact";

/** Category of background or system activity shown in a Bot chat's developer view. */
export type BotSystemActivityKind =
  | "pre-compact-flush"
  | "idle-compact"
  | "limit-resume"
  | "backup-continuation"
  | "setup-prompt"
  | "routine-prompt"
  | "system-message"
  | "system-reply"
  | "system-notification"
  | "background-activity"
  | "compaction";

/**
 * Whether a user-role message in a Bot's thread came from another Bot or thread (via
 * `t3_bot_message`, `t3_thread_send`, or an automatic Bot reply) rather than from the human user.
 * Thread-move markers carry `linkedSender` as provenance, so they are excluded.
 */
export function isBotPeerMessage(message: {
  readonly id?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
  readonly nukoBotGroup?: unknown;
}): boolean {
  if (message.scheduledTaskId !== undefined) return false;
  if (
    message.id !== undefined &&
    message.linkedSender !== undefined &&
    THREAD_MOVE_MESSAGE_ID.test(message.id)
  ) {
    return false;
  }
  return (
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    message.nukoBotGroup !== undefined
  );
}

/**
 * Whether a peer-shaped user-role message came from a linked non-Bot worker thread (`linkedSender`
 * without `nukoBot` and outside a named Bot group) rather than from a peer Bot.
 */
export function isBotLinkedWorkerMessage(message: {
  readonly id?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: { readonly nukoBot?: unknown } | undefined;
  readonly nukoBotGroup?: unknown;
}): boolean {
  return (
    isBotPeerMessage(message) &&
    message.nukoBotGroup === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender !== undefined &&
    message.linkedSender.nukoBot === undefined
  );
}

/**
 * Classifies a Nuko/server housekeeping user-role message in a Bot's thread (pre-compaction
 * memory flush, idle/on-return `/compact`, usage-limit auto-resume, system backup continuation,
 * or other non-peer server/system prompts) using message metadata rather than text matching.
 * Returns null for human messages, Bot-to-Bot peer messages, and scheduled routine runs.
 */
export function botSystemMessageKind(message: {
  readonly id?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly idleCompaction?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
  readonly nukoBotGroup?: unknown;
  readonly text?: string | undefined;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}):
  | "pre-compact-flush"
  | "idle-compact"
  | "limit-resume"
  | "backup-continuation"
  | "system-message"
  | null {
  if (message.scheduledTaskId !== undefined) return null;
  if (isBotPeerMessage(message)) return null;
  if (message.id !== undefined) {
    if (message.id.startsWith(PRE_COMPACT_FLUSH_MESSAGE_PREFIX)) return "pre-compact-flush";
    if (message.id.startsWith(IDLE_COMPACT_MESSAGE_PREFIX)) return "idle-compact";
    if (message.id.startsWith(LIMIT_RESUME_MESSAGE_PREFIX)) return "limit-resume";
    if (message.id.startsWith(BACKUP_CONTINUATION_MESSAGE_PREFIX) && message.createdBy !== "user") {
      return "backup-continuation";
    }
  }
  if (message.idleCompaction !== undefined) return "idle-compact";
  if (message.createdBy === "system") return "system-message";
  if (message.createdBy === "agent" && message.creationSource !== "mcp") {
    if (
      message.text !== undefined &&
      message.text.trim().toLowerCase() === BOT_COMPACTION_COMMAND_TEXT &&
      (message.attachments === undefined || message.attachments.length === 0)
    ) {
      return "idle-compact";
    }
    return "system-message";
  }
  return null;
}

/**
 * Whether a user-role message in a Bot's thread is background Nuko/server upkeep that should stay
 * hidden in the default Bot chat view and appear marked as system activity in developer view.
 */
export function isBotSystemMessage(message: Parameters<typeof botSystemMessageKind>[0]): boolean {
  return botSystemMessageKind(message) !== null;
}

/**
 * Whether a Bot's opening user message is a server-written setup prompt (hidden in default Bot
 * chat when the Bot has no greeting, shown in Developer View). Old rows without provenance keep
 * the existing first-row fallback.
 */
export function isBotSetupPromptCandidate(first: {
  readonly id?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly idleCompaction?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly inputIntent?: string | undefined;
}): boolean {
  if (first.scheduledTaskId !== undefined) return false;
  if (isBotSystemMessage(first)) return false;
  const own = (first.createdBy ?? "user") === "user";
  return (
    own &&
    !(
      first.creationSource === "web" ||
      first.creationSource === "mobile" ||
      first.inputIntent === "steer"
    )
  );
}

/**
 * Whether the message that starts a Bot's turn belongs in the human's main chat: the user's own
 * message (or a forwarded guest message). Scheduled tasks, system wakes, housekeeping messages,
 * and Bot-to-Bot / peer messages (`isBotPeerMessage`) stay out of the main chat; those turns reach
 * the user only through `send_to_user` (or cards like `t3_bot_ask`) unless the user joins the turn.
 */
export function isBotChatMessage(message: {
  readonly id?: string | undefined;
  readonly createdBy: string;
  readonly creationSource?: string | undefined;
  readonly idleCompaction?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
  readonly nukoBotGroup?: unknown;
}): boolean {
  if (message.scheduledTaskId !== undefined) return false;
  if (isBotPeerMessage(message)) return false;
  if (isBotSystemMessage(message)) return false;
  return message.createdBy === "user";
}

/** The peer's message stays in Bot chat. Only the receiving Bot's answer goes to the owner. */
export const NUKO_OWNER_RELAY_PREFIX = "nuko-bot-reply:owner:";

/** A reply from a narrower runtime arrives as a watch notification instead of a user item. */
export function botReplyNotificationOwner(id: string): "human" | "peer" | undefined {
  const prefix = "turn-item:message:";
  if (!id.startsWith(prefix)) return undefined;
  const messageId = id.slice(prefix.length).replaceAll("%3A", ":");
  if (messageId.startsWith(NUKO_OWNER_RELAY_PREFIX)) return "human";
  return messageId.startsWith("nuko-bot-reply:") ? "peer" : undefined;
}

export function isBotChatReplyInput(message: Parameters<typeof isBotChatMessage>[0]): boolean {
  return (
    isBotChatMessage(message) ||
    (message.createdBy === "agent" &&
      message.creationSource === "server" &&
      message.id?.startsWith(NUKO_OWNER_RELAY_PREFIX) === true)
  );
}

const RESTART_BACKGROUND_WORK_ONLY_SUMMARIES = new Set([
  "T3 Code restarted and stopped background work",
  "The agent runtime exited and stopped background work",
]);
const RESTART_BACKGROUND_WORK_NOTE_PREFIXES = [
  "Note: the T3 server restarted, and this background work was cancelled before it finished.",
  "Note: the agent runtime process exited, and this background work was cancelled before it finished.",
] as const;
const RESTART_CONTINUE_PROMPT_MARKER = "Continue where you left off.";
const hasRestartContinueParagraph = (text: string): boolean =>
  text.startsWith(RESTART_CONTINUE_PROMPT_MARKER) ||
  text.includes(`\n\n${RESTART_CONTINUE_PROMPT_MARKER}`);

/** Whether a turn-item id belongs to a server restart-continuation prompt (raw or percent-encoded). */
export function isRestartContinuationTurnItemId(id: string): boolean {
  return id.includes("restart-continuation:") || id.includes("restart-continuation%3A");
}

/**
 * Whether a restart-continuation message only notifies the agent that background work from an
 * already-settled turn was cancelled (not resuming an interrupted turn with "Continue where you
 * left off."). In a Bot thread such wakes stay private unless the Bot calls `send_to_user`.
 */
export function isBotRestartBackgroundWorkNoticeMessage(message: {
  readonly id?: string | undefined;
  readonly text?: string | undefined;
  readonly notification?: { readonly summary?: string | undefined } | undefined;
}): boolean {
  if (message.id !== undefined && !message.id.startsWith("message:restart-continuation:")) {
    return false;
  }
  if (message.text !== undefined && hasRestartContinueParagraph(message.text)) {
    return false;
  }
  if (
    message.notification?.summary !== undefined &&
    RESTART_BACKGROUND_WORK_ONLY_SUMMARIES.has(message.notification.summary)
  ) {
    return true;
  }
  return (
    message.text !== undefined &&
    RESTART_BACKGROUND_WORK_NOTE_PREFIXES.some((prefix) => message.text!.startsWith(prefix))
  );
}

export function nukoStartsFinalAnswerOnly(
  chain: ReadonlyArray<{
    readonly nukoMixedOriginWake?: true | undefined;
    readonly ownerJoined: boolean;
    readonly lifted?: boolean | undefined;
  }>,
): boolean {
  for (const [index, run] of chain.entries()) {
    if (run.lifted === true || (index > 0 && run.ownerJoined)) return false;
    if (run.nukoMixedOriginWake === true) return true;
  }
  return false;
}

type FinalAnswerOnlyProjection = BotChatRunProjection & {
  readonly nukoFinalAnswerOnlyRunIds?: ReadonlyArray<string> | undefined;
  readonly nukoFinalAnswerLiftedRunIds?: ReadonlyArray<string> | undefined;
  readonly visibleTurnItems?:
    | ReadonlyArray<{
        readonly item: {
          readonly type: string;
          readonly runId: string | null;
          readonly questionAnswer?: unknown;
          readonly responseMode?: "message" | undefined;
        };
      }>
    | undefined;
};

function finalAnswerOnlyRuns(projection: FinalAnswerOnlyProjection) {
  const restricted = new Set<string>(projection.nukoFinalAnswerOnlyRunIds);
  const lifted = new Set<string>(projection.nukoFinalAnswerLiftedRunIds);
  const runs = projection.runs ?? [];
  if (!runs.some((run) => run.nukoMixedOriginWake === true)) return { restricted, lifted };
  const { runIds, parentByRunId } = botChatLineage(projection);
  const mixedRunIds = new Set(
    runs.flatMap((run) => (run.nukoMixedOriginWake === true ? [run.id] : [])),
  );
  const joinedRunIds = new Set([
    ...projection.messages.flatMap((message) =>
      message.role === "user" && message.runId !== null && isBotChatReplyInput(message)
        ? [message.runId]
        : [],
    ),
    ...(projection.visibleTurnItems ?? []).flatMap(({ item }) =>
      item.type === "user_input_request" &&
      item.questionAnswer !== undefined &&
      item.responseMode !== "message" &&
      item.runId !== null
        ? [item.runId]
        : [],
    ),
  ]);
  for (const runId of runIds) {
    const chain: Array<{ nukoMixedOriginWake?: true; ownerJoined: boolean; lifted: boolean }> = [];
    for (
      let id: string | undefined = runId;
      id !== undefined && chain.length <= runs.length;
      id = parentByRunId.get(id)
    ) {
      chain.push({
        ...(mixedRunIds.has(id) ? { nukoMixedOriginWake: true as const } : {}),
        ownerJoined: joinedRunIds.has(id),
        lifted: lifted.has(id),
      });
    }
    if (nukoStartsFinalAnswerOnly(chain)) restricted.add(runId);
    else if (chain.some((run) => run.nukoMixedOriginWake === true)) lifted.add(runId);
  }
  return { restricted, lifted };
}

export function botFinalAnswerOnlyRunIds(projection: FinalAnswerOnlyProjection): Set<string> {
  return finalAnswerOnlyRuns(projection).restricted;
}

export function botFinalAnswerLiftedRunIds(projection: FinalAnswerOnlyProjection): Set<string> {
  return finalAnswerOnlyRuns(projection).lifted;
}

/**
 * The run whose work ended and so started this one: background work that finished, failed or
 * stopped (not a progress update such as a Monitor's new output), or a delegated task.
 */
export function botEndedWorkParentRunId<Id extends string>(
  run: { readonly backgroundContinuationOfRunId?: Id | undefined },
  starter:
    | {
        readonly notification?: { readonly outcome?: string | undefined } | undefined;
        readonly delegatedCompletion?: { readonly parentRunId: Id } | undefined;
      }
    | undefined,
): Id | undefined {
  const outcome = starter?.notification?.outcome;
  return (
    (outcome !== undefined && outcome !== "updated"
      ? run.backgroundContinuationOfRunId
      : undefined) ?? starter?.delegatedCompletion?.parentRunId
  );
}

type BotChatRunProjection = {
  readonly messages: ReadonlyArray<
    Parameters<typeof isBotChatMessage>[0] & {
      readonly role: string;
      readonly runId: string | null;
      readonly text?: string | undefined;
      readonly notification?:
        | { readonly summary?: string | undefined; readonly outcome?: string | undefined }
        | undefined;
      readonly delegatedCompletion?: { readonly parentRunId: string } | undefined;
    }
  >;
  readonly runs?:
    | ReadonlyArray<{
        readonly id: string;
        readonly userMessageId?: string | undefined;
        readonly restartContinuationOfRunId?: string | undefined;
        readonly restartBackgroundWorkOnly?: true | undefined;
        readonly usageLimitContinuationOfRunId?: string | undefined;
        readonly manualContinuationOfRunId?: string | undefined;
        readonly backgroundContinuationOfRunId?: string | undefined;
        readonly nukoBotChatOwned?: true | undefined;
        readonly nukoMixedOriginWake?: true | undefined;
      }>
    | undefined;
  readonly nukoChatRunIds?: ReadonlyArray<string> | undefined;
};

function botChatLineage(projection: BotChatRunProjection): {
  readonly runIds: Set<string>;
  readonly parentByRunId: ReadonlyMap<string, string>;
} {
  const runIds = new Set<string>(projection.nukoChatRunIds);
  const userMessageById = new Map<string, BotChatRunProjection["messages"][number]>();
  for (const message of projection.messages) {
    if (message.role === "user") {
      if (message.id !== undefined) userMessageById.set(message.id, message);
      if (message.runId !== null && isBotChatReplyInput(message)) runIds.add(message.runId);
    }
  }
  const parentByRunId = new Map<string, string>();
  for (const run of projection.runs ?? []) {
    const restartParentId = (() => {
      if (run.restartContinuationOfRunId === undefined) return undefined;
      if (run.restartBackgroundWorkOnly === true) return undefined;
      const starter =
        (run.userMessageId !== undefined ? userMessageById.get(run.userMessageId) : undefined) ??
        userMessageById.get(`message:restart-continuation:${run.restartContinuationOfRunId}`);
      if (starter !== undefined && isBotRestartBackgroundWorkNoticeMessage(starter)) {
        return undefined;
      }
      return run.restartContinuationOfRunId;
    })();
    const backgroundParentId =
      run.userMessageId === undefined
        ? undefined
        : botEndedWorkParentRunId(run, userMessageById.get(run.userMessageId));
    const parentId =
      restartParentId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId ??
      backgroundParentId;
    if (parentId !== undefined) parentByRunId.set(run.id, parentId);
  }
  let added = true;
  while (added) {
    added = false;
    for (const [runId, parentId] of parentByRunId) {
      if (!runIds.has(runId) && runIds.has(parentId)) {
        runIds.add(runId);
        added = true;
      }
    }
  }
  return { runIds, parentByRunId };
}

/**
 * Runs whose final reply a Bot's main chat shows: human-started/joined runs, their interrupted-turn
 * continuations, and wakes reporting that background or delegated work they launched ended. Progress
 * wakes, wakes of private runs and cancelled-work restart notices stay private; windowed snapshots
 * carry `nukoChatRunIds`.
 */
export function botChatRunIds(projection: BotChatRunProjection): Set<string> {
  return botChatLineage(projection).runIds;
}

export const BOT_FILE_MAX_CHARS = 64_000;
export const BOT_NOTE_MAX_COUNT = 200;

/** A note's file name under the Bot's notes folder, without `.md`. */
export const BotNoteSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u, {
    message:
      "A note slug is 1-64 lowercase letters, digits and dashes, starting with a letter or digit.",
  }),
);
export type BotNoteSlug = typeof BotNoteSlug.Type;

const NoteTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const NoteSummary = Schema.String.check(Schema.isMaxLength(300));
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const isValidIsoDay = (value: string): boolean => {
  const match = ISO_DAY.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day <= maxDay;
};
export const BotNoteUntil = Schema.String.check(
  Schema.makeFilter(isValidIsoDay, {
    message: "A note's `until` date must be a valid YYYY-MM-DD calendar date.",
  }),
);

/** One line of a Bot's memory index: enough to decide whether to read the note. */
export const BotNoteSummary = Schema.Struct({
  slug: BotNoteSlug,
  title: Schema.String,
  summary: Schema.String,
  updatedAt: IsoDateTime,
  until: Schema.optional(BotNoteUntil),
});
export type BotNoteSummary = typeof BotNoteSummary.Type;

export const BotNote = Schema.Struct({
  ...BotNoteSummary.fields,
  body: Schema.String,
});
export type BotNote = typeof BotNote.Type;

export const BotFilesReadInput = Schema.Struct({ threadId: ThreadId });
export type BotFilesReadInput = typeof BotFilesReadInput.Type;

/** `preferences` is the user's instructions; `notes` is the index of the Bot's active notes. */
export const BotFilesReadResult = Schema.Struct({
  preferences: Schema.String,
  notes: Schema.Array(BotNoteSummary),
  /** All stored note slugs (including expired ones), so new notes never collide with hidden files. */
  takenNoteSlugs: Schema.optional(Schema.Array(BotNoteSlug)),
});
export type BotFilesReadResult = typeof BotFilesReadResult.Type;

export const BotPreferencesWriteInput = Schema.Struct({
  threadId: ThreadId,
  contents: Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS)),
});
export type BotPreferencesWriteInput = typeof BotPreferencesWriteInput.Type;

export const BotNoteReadInput = Schema.Struct({ threadId: ThreadId, slug: BotNoteSlug });
export type BotNoteReadInput = typeof BotNoteReadInput.Type;

export const BotNoteWriteFields = {
  slug: BotNoteSlug,
  title: NoteTitle,
  summary: NoteSummary,
  body: Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS)),
  until: Schema.optional(Schema.NullOr(BotNoteUntil)),
};
export const BotNoteWriteInput = Schema.Struct({ threadId: ThreadId, ...BotNoteWriteFields });
export type BotNoteWriteInput = typeof BotNoteWriteInput.Type;

export const BotNoteDeleteInput = BotNoteReadInput;
export type BotNoteDeleteInput = typeof BotNoteDeleteInput.Type;

/** Starts a new Bot seeded with a handoff of `threadId`, which becomes its first worker. */
export const BotStartInput = Schema.Struct({ threadId: ThreadId });
export type BotStartInput = typeof BotStartInput.Type;

/** Starts a new Bot with no source thread. `instructions` seeds its preferences.md. */
export const BotCreateInput = Schema.Struct({
  title: TrimmedNonEmptyString,
  instructions: Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS)),
  modelSelection: ModelSelection,
  nukoChain: Schema.optional(NukoBotCreateChain), // nuko:
});
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotStartResult = Schema.Struct({ threadId: ThreadId });
export type BotStartResult = typeof BotStartResult.Type;

/** `launched`: a workflow run the Bot started. `manual`: asked for. */
export const BotWatchReason = Schema.Literals(["launched", "manual"]);
export type BotWatchReason = typeof BotWatchReason.Type;

const BotWatchFields = {
  /** Absent means this environment. */
  environmentId: Schema.optionalKey(EnvironmentId),
  reason: BotWatchReason,
  addedAt: IsoDateTime,
};

export const BotThreadWatch = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optionalKey(RunId),
  firstRunId: Schema.optionalKey(RunId),
  unreachableSince: Schema.optionalKey(Schema.Number),
  ...BotWatchFields,
});
export const BotWorkflowRunWatch = Schema.Struct({
  workflowRunId: TrimmedNonEmptyString,
  ...BotWatchFields,
});

/**
 * A thread or workflow run, other than a Bot's workers, whose milestones wake it until it settles.
 * Worker threads need no watch: they always wake their Bot.
 */
export const BotWatch = Schema.Union([BotThreadWatch, BotWorkflowRunWatch]);
export type BotWatch = typeof BotWatch.Type;

export const BotWatchTarget = Schema.Union([
  Schema.Struct({ threadId: ThreadId }),
  Schema.Struct({ workflowRunId: TrimmedNonEmptyString }),
]);
export type BotWatchTarget = typeof BotWatchTarget.Type;

export const botWatchKey = (target: BotWatchTarget): string =>
  "threadId" in target ? `thread:${target.threadId}` : `workflow:${target.workflowRunId}`;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  threadId: ThreadId,
  reason: Schema.Literals([
    "not_a_bot",
    "too_large",
    "io",
    "cannot_start",
    "launch_failed",
    "note_not_found",
    "too_many_notes",
  ]),
  /** Why a Bot cannot start from the thread; safe to show. */
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not_a_bot":
        return `Thread ${this.threadId} is not a Bot.`;
      case "too_large":
        return `A Bot file holds at most ${BOT_FILE_MAX_CHARS} characters.`;
      case "io":
        return `Failed to read or save the Bot files for thread ${this.threadId}.`;
      case "cannot_start":
        return this.detail ?? `A Bot cannot start from thread ${this.threadId}.`;
      case "launch_failed":
        return `The Bot for thread ${this.threadId} could not be started.`;
      case "note_not_found":
        return this.detail ?? "That note does not exist.";
      case "too_many_notes":
        return `A Bot keeps at most ${BOT_NOTE_MAX_COUNT} notes. Merge or delete some first.`;
    }
  }
}
