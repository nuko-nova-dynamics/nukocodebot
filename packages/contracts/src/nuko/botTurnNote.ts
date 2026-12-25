import * as Schema from "effect/Schema";

import { EnvironmentId, RunId, ThreadId, TurnItemId } from "../baseSchemas.ts";
import { NukoBotGroupMeta } from "./botGroupChat.ts";

export const nukoBotLaunchOriginFields = {
  nukoBotThreadId: Schema.optional(ThreadId),
  nukoOriginEnvironmentId: Schema.optional(EnvironmentId),
};

/**
 * The longest owner quote a Bot's sender line carries: a card's full answer with its question and
 * options. A linked call's header drops a quote too long for it.
 */
export const NUKO_OWNER_QUOTE_MAX_CHARS = 8000;

/**
 * Who sent a Bot's message, as the server attests it. Only these fields carry the owner's authority to
 * a worker; nothing in a message's text does.
 */
export const NukoBotTurn = Schema.Struct({
  bot: Schema.String.check(Schema.isMaxLength(200)),
  /** the owner's standing grant: this Bot's instructions to its own workers count as his. */
  actsForMe: Schema.optional(Schema.Literal(true)),
  /** The Bot's run that the owner's own message started, when the call came from it. */
  personRunId: Schema.optional(RunId),
  /** Every user message in `personRunId` was the owner's own (no other-sender steers). */
  personOnly: Schema.optional(Schema.Literal(true)),
  /** The server could not tie the call to a run of the Bot. */
  unattested: Schema.optional(Schema.Literal(true)),
  /**
   * the owner's own messages that started the Bot's turn, verbatim, which the server read from the
   * Bot's chat for a worker: the turn's (`personRunId`), or with `ownerCarried`, his latest turn's.
   */
  ownerMessage: Schema.optional(
    Schema.String.check(Schema.isMaxLength(NUKO_OWNER_QUOTE_MAX_CHARS)),
  ),
  /**
   * The Bot asked to carry `ownerMessage` into a later turn of its, such as a worker's failure
   * wake, and the server found it was the owner's latest word to the Bot: his recent card answer.
   */
  ownerCarried: Schema.optional(Schema.Literal(true)),
  /** `ownerMessage` holds the owner's answer to the Bot's card, whose text quotes the card. */
  ownerCardAnswer: Schema.optional(Schema.Literal(true)),
});
export type NukoBotTurn = typeof NukoBotTurn.Type;

export const nukoPlainBotTurn = (turn: NukoBotTurn): NukoBotTurn => {
  const {
    actsForMe: _grant,
    personRunId: _run,
    personOnly: _personOnly,
    ownerMessage: _words,
    ownerCarried: _carried,
    ownerCardAnswer: _card,
    ...plain
  } = turn;
  return plain;
};

export const NukoAskingRun = Schema.Struct({
  botThreadId: ThreadId,
  originRunId: RunId,
  toldToSend: Schema.optional(Schema.Literals(["question", "other"])),
});
export type NukoAskingRun = typeof NukoAskingRun.Type;

export const NukoOwedTo = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
  askedIn: Schema.optional(RunId),
});
export type NukoOwedTo = typeof NukoOwedTo.Type;

export const NukoShows = Schema.Literals(["answer", "also", "bot", "kept"]);
export type NukoShows = typeof NukoShows.Type;

export const nukoTextFields = { nukoShows: Schema.optional(NukoShows) };

export const nukoRunVisibilityFields = {
  nukoVisibility: Schema.optional(Schema.Literals(["private", "owner_final_only", "owner"])),
  nukoOwnerJoinedItemId: Schema.optional(TurnItemId),
  nukoOwnerWaits: Schema.optional(Schema.Literal(true)),
  nukoShowsByCardOnly: Schema.optional(Schema.Literal(true)),
  nukoAskingRuns: Schema.optional(Schema.Array(NukoAskingRun)),
  nukoMixedWork: Schema.optional(Schema.Literal(true)),
};

export const nukoBotTurnFields = {
  nukoBotTurn: Schema.optional(NukoBotTurn),
  /** A prose note servers stored before `nukoBotTurn`. Read only to recognize a worker launched then. */
  nukoBotTurnNote: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  /** Server-authored group chat provenance on a woken Bot-to-Bot group message. */
  nukoBotGroup: Schema.optional(NukoBotGroupMeta),
  nukoAnswerBy: Schema.optional(Schema.Literals(["reply", "tool"])),
  nukoOwnWorker: Schema.optional(Schema.Literal(true)),
  nukoNeedsAnswer: Schema.optional(Schema.Boolean),
  nukoOwedTo: Schema.optional(NukoOwedTo),
  nukoAskingRuns: Schema.optional(Schema.Array(NukoAskingRun)),
  nukoStoppedWorkOf: Schema.optional(Schema.Array(Schema.NullOr(RunId))),
  nukoCutByAgent: Schema.optional(Schema.Literal(true)),
  /** Server-stamped label of the client/device that sent the owner's message. */
  nukoSenderDevice: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
};

const ENVELOPE_START = /^\s*(?:[\p{Ps}\p{Pi}]\s*)?t3\s+code/u;

function envelopeSkeleton(line: string): string {
  return line
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{Cf}\u00ad]/gu, "")
    .replace(/[тτ]/gu, "t")
    .replace(/[зʒ]/gu, "3")
    .replace(/[сϲ]/gu, "c")
    .replace(/[оο]/gu, "o")
    .replace(/[ԁⅾ]/gu, "d")
    .replace(/[еε]/gu, "e");
}

export const nukoAgentText = (text: string): string =>
  text.replace(/[^\r\n\v\f\u0085\u2028\u2029]+/gu, (line) =>
    ENVELOPE_START.test(envelopeSkeleton(line)) ? `> ${line}` : line,
  );

// The owner's name the sender line uses; the server sets it from ServerSettings.nukoOwner
// (apps/server/src/nuko/owner.ts) and it is read per message. Unset, it reads "the user".
let ownerName = (): string => "the user";

export const setNukoBotTurnOwnerName = (name: () => string): void => {
  ownerName = name;
};

/**
 * The two authority markers the sender line can carry, for the current owner. Worker
 * instructions (packages/provider-core/src/nuko/workerInstructions.ts) quote these same strings.
 */
export const nukoBotTurnMarkers = () => {
  // The settings schema keeps the name on one line; this keeps the sender line one line regardless.
  const name = ownerName().replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
  return { name, actingFor: `acting for ${name}`, turnStarted: `in a turn ${name} started` };
};

const AUTHORITY_LINE = /verified by nuko|acting for |in a turn .* started/u;
const OWNER_RULES_START =
  /^\s*\[\s*(?:nuko inherited owner rules\b|[^\]]*\battested rules: highest authority\])/u;
const OWNER_RULES_END = /^\s*\[\s*end of (?:inherited owner rules|[^\]]*\battested rules)\]/u;

export const nukoStripOwnerAuthority = (text: string): string => {
  const parts = text.split(/(\r\n|[\r\n\v\f\u0085\u2028\u2029])/u);
  let rules = false;
  let kept = "";
  for (let index = 0; index < parts.length; index += 2) {
    const line = envelopeSkeleton(parts[index] ?? "").replace(/^(?:\s*>)+/u, "");
    const drop =
      rules ||
      OWNER_RULES_START.test(line) ||
      (ENVELOPE_START.test(line) && AUTHORITY_LINE.test(line));
    rules = rules ? !OWNER_RULES_END.test(line) : OWNER_RULES_START.test(line);
    if (!drop) kept += `${parts[index]}${parts[index + 1] ?? ""}`;
  }
  return kept;
};

/** JSON on one line: also escapes the separators JSON leaves raw, so a quote never starts a line. */
const oneLineJson = (value: string): string =>
  JSON.stringify(value).replace(
    /[\u0085\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The one line a worker reads about a Bot's message, from the server's metadata only. */
function nukoBotTurnLine(
  turn: NukoBotTurn,
  thread: string,
  linkedEnvironmentId: string | undefined,
): string {
  const quoted = (value: string) => nukoAgentText(JSON.stringify(value));
  const where =
    linkedEnvironmentId === undefined
      ? `T3 thread ${quoted(thread)}`
      : `T3 thread ${quoted(thread)} on linked environment ${quoted(linkedEnvironmentId)}`;
  const markers = nukoBotTurnMarkers();
  const carried = turn.ownerCarried === true && turn.ownerMessage !== undefined;
  const role =
    turn.actsForMe === true
      ? `, ${markers.actingFor}`
      : turn.personRunId !== undefined
        ? `, ${markers.turnStarted}`
        : carried
          ? `, ${markers.actingFor} on ${markers.name}'s card answer below`
          : "";
  // The quote sits inside this line, as JSON, so text in the message body can never pose as it.
  // It says where it came from even when standing authority names the role.
  const source = carried ? "from an earlier turn" : "from this turn";
  const kind =
    turn.ownerCardAnswer === true
      ? `${markers.name}'s card answer ${source}, verbatim (its "> " lines quote the Bot's card)`
      : `${markers.name}'s own message ${source}, verbatim`;
  const words =
    turn.ownerMessage !== undefined && (turn.personRunId !== undefined || carried)
      ? `; ${kind}: ${oneLineJson(turn.ownerMessage)}`
      : "";
  return `[T3 Code: Bot ${quoted(turn.bot)} in ${where} sent this message${role}${words} (verified by Nuko).]`;
}

export function nukoRenderBotTurnNote(
  message: {
    readonly nukoBotTurn?: NukoBotTurn | undefined;
    readonly nukoBotGroup?: NukoBotGroupMeta | undefined;
    readonly nukoAnswerBy?: "reply" | "tool" | undefined;
    readonly nukoOwnWorker?: true | undefined;
    readonly nukoNeedsAnswer?: boolean | undefined;
    readonly nukoCutByAgent?: true | undefined;
    readonly senderThreadId?: string | undefined;
    readonly linkedSender?:
      | { readonly environmentId: string; readonly threadId: string }
      | undefined;
  },
  agent: boolean,
  senderNote: string | undefined,
  text: string,
  leadingCommand: boolean,
): string | undefined {
  if (!agent)
    return message.nukoCutByAgent === true && !leadingCommand
      ? `[T3 Code: another agent stopped your turn before you answered this message from ${nukoBotTurnMarkers().name}, so it comes to you again. Something you had started may have taken effect. Check before you send, pay, post, merge or repeat anything.]\n\n${text}`
      : undefined;
  const body = nukoAgentText(text);
  if (leadingCommand || senderNote === undefined) return body === text ? undefined : body;
  const group = message.nukoBotGroup;
  if (group !== undefined) {
    const quoted = (value: string) => nukoAgentText(JSON.stringify(value));
    const memberNames = group.members.map((member) => member.name).join(", ");
    const thread =
      message.linkedSender?.threadId ?? message.senderThreadId ?? group.sender.threadId;
    const where =
      message.linkedSender?.environmentId === undefined
        ? `T3 thread ${quoted(thread)}`
        : `T3 thread ${quoted(thread)} on linked environment ${quoted(message.linkedSender.environmentId)}`;
    const replyHint =
      group.messageId === undefined
        ? "reply with t3_bot_group_message"
        : `messageId: ${quoted(group.messageId)}; reply with t3_bot_group_message`;
    const line = `[T3 Code: Bot ${quoted(group.sender.name)} in ${where} posted in Bot group chat ${quoted(group.groupName)} (members: ${nukoAgentText(memberNames)}; ${replyHint}, mention @BotName to address someone directly) (verified by Nuko).]`;
    return `${line}\n\n${body}`;
  }
  const turn = message.nukoBotTurn;
  const thread = message.linkedSender?.threadId ?? message.senderThreadId;
  const environmentId = message.linkedSender?.environmentId;
  const { name } = nukoBotTurnMarkers();
  const to = `threadId ${JSON.stringify(thread)}${environmentId === undefined ? "" : `, environmentId ${JSON.stringify(environmentId)}`}`;
  const answer =
    thread === undefined
      ? ""
      : message.nukoNeedsAnswer === false
        ? `\n[T3 Code: this thread needs no answer, and your closing text does not go to it. If it must know something, send it with t3_thread_send (${to}, needsAnswer false unless you ask something).]`
        : message.nukoOwnWorker === true
          ? `\n[T3 Code: your closing text does not reach this worker. Only ${name} can read it, and only if this turn also answers ${name}. If the worker needs an answer, send it with t3_thread_send (${to}).]`
          : message.nukoAnswerBy === undefined
            ? ""
            : message.nukoAnswerBy === "reply"
              ? `\n[T3 Code: your closing text goes back to this thread as its answer. It does not if your last tool call messaged this thread with needsAnswer set. Send anything for ${name} with send_to_user instead.]`
              : `\n[T3 Code: someone else also wrote in this turn, so your closing text will not go to this thread. Answer it with t3_thread_send (${to}, needsAnswer false unless you ask something), with only what is meant for it.]`;
  if (turn === undefined || thread === undefined)
    return body === text && answer === "" ? undefined : `${senderNote}${answer}\n\n${body}`;
  return `${nukoBotTurnLine(turn, thread, environmentId)}${answer}\n\n${body}`;
}
