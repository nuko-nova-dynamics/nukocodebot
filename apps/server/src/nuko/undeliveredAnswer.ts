import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

type Threads = Pick<ThreadManagementServiceShape, "getThreadShell" | "sendToThread">;

const tellBot = Effect.fn("Nuko.tellBotUndelivered")(function* (
  threads: Threads,
  botThreadId: ThreadId,
  key: string,
  text: string,
) {
  const bot = yield* threads.getThreadShell(botThreadId);
  if (bot === null || bot.deletedAt !== null || bot.archivedAt !== null) return;
  const id = `nuko-undelivered:${key}`;
  yield* threads.sendToThread({
    projectId: bot.projectId,
    commandId: CommandId.make(id),
    threadId: botThreadId,
    messageId: MessageId.make(id),
    text,
    notification: {
      source: { kind: "system" },
      outcome: "failed",
      summary: "Your answer was not delivered",
      detail: text,
    },
    attachments: [],
    mode: "queue",
    createdBy: "agent",
    creationSource: "server",
  });
});

export const nukoTellLinkedUndelivered = (
  threads: Threads,
  answer: {
    readonly botThreadId: ThreadId;
    readonly threadId: ThreadId;
    readonly environmentId: string;
    readonly requestId: string;
    readonly text: string;
  },
  refusal: string | undefined,
) =>
  tellBot(
    threads,
    answer.botThreadId,
    answer.requestId,
    `Your answer to thread ${answer.threadId} on a linked machine (environmentId ${answer.environmentId}) was not delivered: ${
      refusal === undefined
        ? "that machine could not be reached for 24 hours"
        : `it was refused there (${refusal})`
    }. Nothing sends it again by itself. If it still matters, send it yourself or tell who is waiting for it. It began: "${answer.text.slice(0, 200)}"`,
  );

export const nukoTellReplyFailed = (threads: Threads, botThreadId: ThreadId, runId: RunId) =>
  tellBot(
    threads,
    botThreadId,
    `${runId}`,
    `Your answer in run ${runId} did not reach everyone who asked: sending it failed several times. Nothing sends it again by itself. Read that run with t3_thread_read (threadId ${botThreadId}), and if the answer still matters, send it with t3_bot_message or t3_thread_send.`,
  );
