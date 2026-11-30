import * as Schema from "effect/Schema";

import { ThreadId } from "../baseSchemas.ts";

export const nukoBotLaunchOriginFields = {
  nukoBotThreadId: Schema.optional(ThreadId),
};

export const nukoBotTurnFields = {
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

export function nukoRenderBotTurnNote(
  message: {
    readonly nukoBotTurnNote?: string | undefined;
    readonly linkedSender?: { readonly environmentId: string } | undefined;
  },
  agent: boolean,
  senderNote: string | undefined,
  text: string,
  leadingCommand: boolean,
): string | undefined {
  if (!agent) return undefined;
  const body = nukoAgentText(text);
  if (leadingCommand || senderNote === undefined) return body === text ? undefined : body;
  const note = message.nukoBotTurnNote;
  if (note === undefined) return body === text ? undefined : `${senderNote}\n\n${body}`;
  const source =
    message.linkedSender === undefined
      ? "server-attested Bot turn"
      : `Bot turn attested by linked environment ${JSON.stringify(message.linkedSender.environmentId)}`;
  return `${senderNote}\n[T3 Code, ${source}: ${note}]\n\nBot message:\n${body}`;
}
