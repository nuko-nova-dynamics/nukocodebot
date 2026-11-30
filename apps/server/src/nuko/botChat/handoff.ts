import { nukoIsBot } from "@t3tools/contracts";
import type { NukoBotChatEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoClip } from "./clip.ts";

const firstLine = (text: string) => text.split("\n").find((line) => line.trim() !== "") ?? "";

/**
 * Marks a Bot's t3_thread_send to another Bot as a hand-off, which the sender's chat shows as
 * "Asked {name}: …". Sends to workers and other threads stay out of the chat.
 */
export const nukoMarkHandoff = Effect.fn("Nuko.markHandoff")(function* <
  A extends { readonly threadId: ThreadId },
>(input: { readonly message: string }, sent: A) {
  const { thread: caller } = yield* McpInvocationContext.McpInvocationContext;
  if (caller?.bot !== true || caller.subagent === true || sent.threadId === caller.threadId) {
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
