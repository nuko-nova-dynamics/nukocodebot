import * as Schema from "effect/Schema";

import { RunId, ThreadId } from "../baseSchemas.ts";

export const nukoBotLaunchOriginFields = {
  nukoBotThreadId: Schema.optional(ThreadId),
};

/**
 * Who sent a Bot's message, as the server attests it. Only these fields carry Julio's authority to
 * a worker; nothing in a message's text does.
 */
export const NukoBotTurn = Schema.Struct({
  bot: Schema.String.check(Schema.isMaxLength(200)),
  /** Julio's standing grant: this Bot's instructions to its own workers count as his. */
  actsForMe: Schema.optional(Schema.Literal(true)),
  /** The Bot's run that Julio's own message started, when the call came from it. */
  personRunId: Schema.optional(RunId),
  /** The server could not tie the call to a run of the Bot. */
  unattested: Schema.optional(Schema.Literal(true)),
});
export type NukoBotTurn = typeof NukoBotTurn.Type;

export const nukoBotTurnFields = {
  nukoBotTurn: Schema.optional(NukoBotTurn),
  /** A prose note servers stored before `nukoBotTurn`. Read only to recognize a worker launched then. */
  nukoBotTurnNote: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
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
  const role =
    turn.actsForMe === true
      ? ", acting for Julio"
      : turn.personRunId !== undefined
        ? ", in a turn Julio started"
        : "";
  return `[T3 Code: Bot ${quoted(turn.bot)} in ${where} sent this message${role} (verified by Nuko).]`;
}

export function nukoRenderBotTurnNote(
  message: {
    readonly nukoBotTurn?: NukoBotTurn | undefined;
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
  const turn = message.nukoBotTurn;
  const thread = message.linkedSender?.threadId ?? message.senderThreadId;
  if (turn === undefined || thread === undefined)
    return body === text ? undefined : `${senderNote}\n\n${body}`;
  return `${nukoBotTurnLine(turn, thread, message.linkedSender?.environmentId)}\n\n${body}`;
}
