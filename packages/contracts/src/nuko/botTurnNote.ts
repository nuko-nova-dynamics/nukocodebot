import * as Schema from "effect/Schema";

import { EnvironmentId, MessageId, PositiveInt, RunId, ThreadId } from "../baseSchemas.ts";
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

export const NUKO_BOT_EXCHANGE_MAX_TURNS = 4;

const NukoBotExchangeId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

const NukoBotExchangeMaxTurns = PositiveInt.check(Schema.isLessThanOrEqualTo(100));

export const NukoBotExchangeRequest = Schema.Struct({
  exchangeId: Schema.optional(NukoBotExchangeId),
  inReplyToMessageId: Schema.optional(MessageId),
  maxTurns: Schema.optional(NukoBotExchangeMaxTurns),
});
export type NukoBotExchangeRequest = typeof NukoBotExchangeRequest.Type;

export const NukoBotExchange = Schema.Struct({
  exchangeId: NukoBotExchangeId,
  turn: PositiveInt,
  maxTurns: NukoBotExchangeMaxTurns,
  inReplyToMessageId: Schema.optional(MessageId),
  bot: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  environmentId: Schema.optional(EnvironmentId),
});
export type NukoBotExchange = typeof NukoBotExchange.Type;

export const nukoBotTurnFields = {
  nukoBotTurn: Schema.optional(NukoBotTurn),
  nukoBotExchange: Schema.optional(NukoBotExchange),
  /** A prose note servers stored before `nukoBotTurn`. Read only to recognize a worker launched then. */
  nukoBotTurnNote: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  /** Server-authored group chat provenance on a woken Bot-to-Bot group message. */
  nukoBotGroup: Schema.optional(NukoBotGroupMeta),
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
  exchange: NukoBotExchange | undefined,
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
  const exchangeNote =
    exchange === undefined
      ? ""
      : `, exchange ${quoted(exchange.exchangeId)}, turn ${exchange.turn}`;
  return `[T3 Code: Bot ${quoted(turn.bot)} in ${where} sent this message${role}${words}${exchangeNote} (verified by Nuko).]`;
}

export function nukoRenderBotTurnNote(
  message: {
    readonly nukoBotTurn?: NukoBotTurn | undefined;
    readonly nukoBotExchange?: NukoBotExchange | undefined;
    readonly nukoBotGroup?: NukoBotGroupMeta | undefined;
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
  if (!agent) return undefined;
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
  const exchange = message.nukoBotExchange;
  if (turn === undefined || thread === undefined) {
    if (exchange === undefined || thread === undefined)
      return body === text ? undefined : `${senderNote}\n\n${body}`;
    const quoted = (value: string) => nukoAgentText(JSON.stringify(value));
    const where =
      message.linkedSender?.environmentId === undefined
        ? `T3 thread ${quoted(thread)}`
        : `T3 thread ${quoted(thread)} on linked environment ${quoted(message.linkedSender.environmentId)}`;
    const line = `[T3 Code: Bot ${quoted(exchange.bot ?? thread)} in ${where} sent this message, exchange ${quoted(exchange.exchangeId)}, turn ${exchange.turn} (verified by Nuko).]`;
    return `${line}\n\n${body}`;
  }
  return `${nukoBotTurnLine(turn, thread, message.linkedSender?.environmentId, exchange)}\n\n${body}`;
}
