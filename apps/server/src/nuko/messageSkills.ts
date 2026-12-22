import {
  nukoIsBot,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  nukoInertSkills,
  nukoSkillsInOwnWords,
  nukoTypedSkills,
} from "@t3tools/shared/nuko/typedSkills";

import { isProviderCommand } from "../orchestration-v2/runOutput.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

type Thread = Pick<OrchestrationV2AppThread, "botConfig" | "lineage"> | null;
export type NukoSkillMessage = Pick<OrchestrationV2ConversationMessage, "text" | "attachments"> &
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
  const appControl = isProviderCommand(message) ? /^\s*\/([a-z]+)/iu.exec(message.text)?.[1] : null;
  return appControl == null ? [] : [appControl];
};

export const nukoMessagePrompt = (
  thread: Thread,
  message: NukoSkillMessage,
  promptSkills = nukoMessageSkills(thread, message),
): string => {
  const ownWords = nukoSkillsInOwnWords(message.text);
  const typed = nukoTypedSkills(message);
  const text = projectComposerContextForProvider({
    text: message.text,
    records: message.context?.records ?? [],
    nukoQuote: (added) =>
      nukoInertSkills(
        added,
        [],
        (name) => promptSkills.includes(name) && (ownWords.includes(name) || !typed.includes(name)),
      ),
  });
  if (canStartSkills(thread, message) || isProviderCommand(message)) {
    return withMessageSenderNote(message, text);
  }
  const inert = nukoInertSkills(text, [], (name) => promptSkills.includes(name));
  return withMessageSenderNote(message, LEADING_COMMAND.test(text) ? `Message:\n${inert}` : inert);
};
