import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { m } from "../../../i18n/messages";
import { msg } from "gt-react-native";

/** A Bot's composer names who reads the message, as on web: "Message Nico". */
export function nukoComposerPlaceholder(
  thread: Pick<EnvironmentThreadShell, "title" | "botConfig"> | null | undefined,
): string | null {
  if (thread?.botConfig == null) return null;
  return m(msg("Message {name}", { name: thread.title }));
}
