import {
  CommandId,
  MessageId,
  type MilestoneEvent,
  nukoIsBot,
  type OrchestrationV2ConversationMessage,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

const REPLY_TEXT_MAX = 20_000;

/**
 * The Bots whose t3_thread_send started or steered a run. A reply this server delivered is
 * `creationSource: "server"`, and so is a backup continuation of a turn it started, so an answer
 * to a reply never goes back and two Bots cannot loop.
 */
const nukoReplyRecipients = (
  selfId: ThreadId,
  messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "role" | "createdBy" | "creationSource" | "senderThreadId" | "linkedSender"
    >
  >,
): ReadonlyArray<ThreadId> => [
  ...new Set(
    messages.flatMap((message) =>
      message.role === "user" &&
      message.createdBy === "agent" &&
      message.creationSource === "mcp" &&
      message.linkedSender === undefined &&
      message.senderThreadId !== undefined &&
      message.senderThreadId !== selfId
        ? [message.senderThreadId]
        : [],
    ),
  ),
];

const sentTo = (input: unknown): string | undefined =>
  typeof input === "object" && input !== null && "threadId" in input
    ? String((input as { readonly threadId: unknown }).threadId)
    : undefined;

/**
 * When a Bot's turn that another Bot's message started completes, sends its last reply to that
 * Bot as a message from its thread, as its own t3_thread_send would. Skipped for a Bot it already
 * wrote to with t3_thread_send in that turn.
 */
export const nukoReplyToSenders = Effect.fn("Nuko.replyToSenders")(function* (
  threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "sendToThread"
  >,
  event: MilestoneEvent,
) {
  if (event.type !== "thread.run_settled" || event.outcome !== "completed") return;
  if (event.threadId === null) return;
  const bot = yield* threads.getThreadShell(event.threadId).pipe(Effect.orElseSucceed(() => null));
  if (!nukoIsBot(bot) || bot.deletedAt !== null) return;
  const { messages, turnItems } = yield* threads.getThreadRecords(
    bot.id,
    ["messages", "turnItems"],
    { messageRunIds: [event.runId], turnItemRunId: event.runId, turnItemTypes: ["dynamic_tool"] },
  );
  const recipients = nukoReplyRecipients(bot.id, messages);
  if (recipients.length === 0) return;
  const reply = messages
    .filter((message) => message.role === "assistant" && message.text.trim() !== "")
    .at(-1)?.text;
  if (reply === undefined) return;
  const written = new Set(
    turnItems.flatMap((item) =>
      item.type === "dynamic_tool" && resolveT3McpToolId(item.toolName) === "t3_thread_send"
        ? [sentTo(item.input)]
        : [],
    ),
  );
  const text =
    reply.length <= REPLY_TEXT_MAX
      ? `${bot.title}'s answer to your message:\n\n${reply}`
      : `${bot.title}'s answer to your message, cut at ${REPLY_TEXT_MAX} characters (read the rest with t3_thread_read, threadId ${bot.id}):\n\n${reply.slice(0, REPLY_TEXT_MAX)}`;
  for (const recipientId of recipients) {
    if (written.has(recipientId)) continue;
    const recipient = yield* threads
      .getThreadShell(recipientId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!nukoIsBot(recipient) || recipient.deletedAt !== null || recipient.archivedAt !== null)
      continue;
    // One id per run and recipient, so a repeated settle replays the first send.
    const id = `nuko-bot-reply:${event.runId}:${recipientId}`;
    yield* threads.sendToThread({
      projectId: recipient.projectId,
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      threadId: recipientId,
      senderThreadId: bot.id,
      text,
      attachments: [],
      mode: "auto",
      createdBy: "agent",
      creationSource: "server",
    });
  }
});
