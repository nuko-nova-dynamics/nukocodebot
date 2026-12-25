import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";

/** A Bot's composer names who reads the message, as on web: "Message Nico". */
export function nukoComposerPlaceholder(
  thread: Pick<EnvironmentThreadShell, "title" | "botConfig" | "lineage"> | null | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  if (!nukoIsBot(thread, true)) return null;
  return resolve(msg`Message ${{ name: thread.title }}`);
}

/** The message box's placeholder while answering a question card chosen via Something else. */
export function nukoQuestionPlaceholder(resolve: MessageResolver = mSource): string {
  return resolve(msg`Type your answer`);
}
