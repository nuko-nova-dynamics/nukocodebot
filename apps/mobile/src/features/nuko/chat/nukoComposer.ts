import { nukoIsBot } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { m } from "../../../i18n/messages";
import { msg } from "gt-react-native";

/** A Bot's composer names who reads the message, as on web: "Message Nico". */
export function nukoComposerPlaceholder(
  thread: Pick<EnvironmentThreadShell, "title" | "botConfig" | "lineage"> | null | undefined,
): string | null {
  if (!nukoIsBot(thread, true)) return null;
  return m(msg`Message ${{ name: thread.title }}`);
}

/** The message box's line while a question card waits, as in Grok Bot's chat. */
export function nukoQuestionPlaceholder(): string {
  return m(
    msg({
      context: "composer placeholder while a Bot's question card waits for an answer",
    })`Type your answer, or talk about something else`,
  );
}
