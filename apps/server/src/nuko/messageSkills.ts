import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { nukoMentionsIn, nukoQuoteRecord, nukoTypedSkills } from "@t3tools/shared/nuko/typedSkills";

import { isProviderCommand } from "../orchestration-v2/runOutput.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

type Thread = Pick<OrchestrationV2AppThread, "botConfig" | "lineage"> | null;
export type NukoSkillMessage = Pick<
  OrchestrationV2ConversationMessage,
  "text" | "attachments" | "nukoCutsByAgents"
> &
  Parameters<typeof nukoIsOwnerMessage>[0] &
  Parameters<typeof withMessageSenderNote>[0];

const LEADING_COMMAND = /^\s*[/\p{Sc}]/u;

const canStartSkills = (thread: Thread, message: NukoSkillMessage) =>
  !nukoIsBot(thread, true) || nukoIsOwnerMessage(message);

export const nukoRunsAsCommand = (thread: Thread, message: NukoSkillMessage): boolean =>
  isSlashCommand(message) && (canStartSkills(thread, message) || isProviderCommand(message));

export const nukoMessageSkills = (
  thread: Thread,
  message: NukoSkillMessage,
): ReadonlyArray<string> => {
  if (canStartSkills(thread, message)) return nukoTypedSkills(message);
  const appControl = isProviderCommand(message) ? /^\s*(\/[a-z]+)/iu.exec(message.text)?.[1] : null;
  return appControl == null ? [] : [appControl];
};

const CUT_BY_AGENT =
  "[T3 Code: you had already read this message, or an earlier version of it, when another agent stopped your turn before you answered. So it comes to you again. Something you had started may have taken effect: check before you send, pay, post, merge or repeat anything.]";

const promptAsSent = (
  thread: Thread,
  message: NukoSkillMessage,
  quote = (quoted: string) => quoted,
): string => {
  const text = projectComposerContextForProvider({
    text: message.text,
    records: (message.context?.records ?? []).map((record) => nukoQuoteRecord(record, quote)),
    nukoQuote: quote,
  });
  if (canStartSkills(thread, message) || isProviderCommand(message)) {
    return withMessageSenderNote(message, text);
  }
  const quoted = quote(text);
  return withMessageSenderNote(
    message,
    LEADING_COMMAND.test(text) ? `Message:\n${quoted}` : quoted,
  );
};

export const nukoMessagePrompt = (...input: Parameters<typeof promptAsSent>): string => {
  const [, message] = input;
  const prompt = promptAsSent(...input);
  return message.nukoCutsByAgents !== undefined && !isProviderCommand(message)
    ? `${prompt.trimEnd()}\n\n${CUT_BY_AGENT}`
    : prompt;
};

export const nukoSkillRanges = (
  message: string,
  quotedAt: ReadonlyArray<number>,
  prompt: string,
  history = "",
) => {
  const end = prompt.trimEnd().length;
  return {
    nukoAddedLength: Math.max(0, end - message.length),
    nukoQuotedMentions: [
      ...nukoMentionsIn(history).map((at) => end + history.length - at),
      ...quotedAt.map((at) => end - at),
    ],
  };
};
