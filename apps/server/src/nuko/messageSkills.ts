import {
  nukoIsBot,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { nukoTypedSkills } from "@t3tools/shared/nuko/typedSkills";

import { isProviderCommand } from "../orchestration-v2/runOutput.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

type Thread = Pick<OrchestrationV2AppThread, "botConfig" | "lineage"> | null;
type Message = Pick<OrchestrationV2ConversationMessage, "text" | "attachments"> &
  Parameters<typeof nukoIsOwnerMessage>[0] &
  Parameters<typeof withMessageSenderNote>[0];

const LEADING_COMMAND = /^\s*[/\p{Sc}]/u;

const canStartSkills = (thread: Thread, message: Message) =>
  !nukoIsBot(thread, true) || nukoIsOwnerMessage(message);

export const nukoMessageSkills = (thread: Thread, message: Message): ReadonlyArray<string> =>
  canStartSkills(thread, message) ? nukoTypedSkills(message) : [];

export const nukoMessagePrompt = (thread: Thread, message: Message): string => {
  const text = projectComposerContextForProvider({
    text: message.text,
    records: message.context?.records ?? [],
  });
  const staysInertAsText =
    !canStartSkills(thread, message) && !isProviderCommand(message) && LEADING_COMMAND.test(text);
  return withMessageSenderNote(message, staysInertAsText ? `Message:\n${text}` : text);
};
