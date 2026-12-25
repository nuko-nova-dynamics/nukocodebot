import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { environmentShell } from "~/state/shell";
import { nukoBotMessageWords, nukoPresentsWith } from "./threadNotifications.logic";

/**
 * Whether a thread's notification reaches the owner after its Bot's notification settings
 * (`nukoPresentsWith`). A worker's approval never does here: `startNukoNeedsYouNotifications`
 * raises it from its needs-you row.
 */
export function nukoPresents(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
  notification: "input" | "completion",
  status: string,
): boolean {
  const findThread = (threadId: string) => {
    const shell = registry.get(environmentShell.stateValueAtom(environmentId));
    return Option.isSome(shell.snapshot)
      ? shell.snapshot.value.threads.find((candidate) => candidate.id === threadId)
      : undefined;
  };
  return nukoPresentsWith(thread, findThread, notification, status, Date.now());
}

/**
 * The title and body of a Bot's own notification, which names the Bot (`nukoBotMessageWords`);
 * null for any other. A message's body is null when the server kept no preview of it. The
 * thread's shell holds no text of a pending request, so an approval or question says which it is.
 */
export function nukoBotNotificationWords(
  thread: OrchestrationV2ThreadShell,
  notification: "input" | "completion",
  status: string,
  m: MessageResolver,
): { readonly title: string; readonly body: string | null } | null {
  const words = nukoBotMessageWords(thread, notification, status);
  if (words === null) return null;
  if (words.kind === "message") return { title: words.title, body: words.body };
  return {
    title: m(
      msg({ context: "notification title; bot is a Bot's name" })`${{ bot: words.bot }} needs you`,
    ),
    body:
      words.kind === "approval"
        ? m(
            msg({
              context: "notification body: a Bot waits for the user's approval",
            })`Waits for your approval`,
          )
        : m(
            msg({
              context: "notification body: a Bot asked the user a question",
            })`Asked you a question`,
          ),
  };
}
