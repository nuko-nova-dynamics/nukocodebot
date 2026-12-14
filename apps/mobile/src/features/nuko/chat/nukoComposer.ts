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

/** The message box's placeholder while answering a question card chosen via Something else. */
export function nukoQuestionPlaceholder(): string {
  return m(msg`Type your answer`);
}
