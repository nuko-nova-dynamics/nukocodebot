import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoClip } from "./clip.ts";

const firstLine = (text: string) => text.split("\n").find((line) => line.trim() !== "") ?? "";

/**
 * Marks a Bot's t3_thread_send or t3_bot_message to another Bot (local or forwarded from a linked
 * Bot) as a hand-off, which the sender's Bot-to-Bot channel records. Sends to workers and other
 * threads stay out of the chat.
 */
export const nukoMarkHandoff = Effect.fn("Nuko.markHandoff")(function* <
  A extends { readonly threadId: ThreadId },
>(input: { readonly message: string }, sent: A) {
  const { thread: caller, client } = yield* McpInvocationContext.McpInvocationContext;
  const isLocalBot =
    caller?.bot === true && caller.subagent !== true && sent.threadId !== caller.threadId;
  const isLinkedBot =
    caller === undefined && client?.linked === true && client.senderThread?.nukoBot !== undefined;
  if (!isLocalBot && !isLinkedBot) {
    return sent;
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const target = yield* threads
    .getThreadShell(sent.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!nukoIsBot(target, true)) return sent;
  const nukoChat: NukoBotChatEvent = {
    kind: "handoff",
    threadId: target.id,
    name: nukoClip(target.title, 300),
    text: nukoClip(firstLine(input.message), 300),
  };
  return { ...sent, nukoChat };
});

/**
 * Marks a Bot's t3_bot_message to a Bot on a linked machine as a hand-off, carrying the peer's
 * environmentId so the Bot-to-Bot channel groups outbound sends with incoming linked replies.
 */
export const nukoMarkLinkedHandoff = Effect.fn("Nuko.markLinkedHandoff")(function* <
  A extends { readonly threadId: ThreadId },
>(
  input: {
    readonly message: string;
    readonly name: string;
    readonly environmentId: EnvironmentId;
  },
  sent: A,
) {
  const { thread: caller } = yield* McpInvocationContext.McpInvocationContext;
  if (caller?.bot !== true || caller.subagent === true) {
    return sent;
  }
  const nukoChat: NukoBotChatEvent = {
    kind: "handoff",
    threadId: sent.threadId,
    environmentId: input.environmentId,
    name: nukoClip(input.name, 300),
    text: nukoClip(firstLine(input.message), 300),
  };
  return { ...sent, nukoChat };
});

/**
 * Stamps the remote machine's `environmentId` on a handoff returned by a forwarded `t3_thread_send`
 * so the sender's Bot-to-Bot channel groups it with linked replies from that remote Bot.
 */
export function nukoStampForwardedHandoffEnvironment<
  A extends { readonly nukoChat?: NukoBotChatEvent | undefined },
>(sent: A, environmentId: EnvironmentId): A {
  if (sent.nukoChat?.kind !== "handoff" || sent.nukoChat.environmentId !== undefined) {
    return sent;
  }
  return {
    ...sent,
    nukoChat: {
      ...sent.nukoChat,
      environmentId,
    },
  };
}
