import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import type { NukoLinkedBotReply } from "./botChat/linkedReply.ts";

type Threads = Pick<ThreadManagementServiceShape, "getThreadShell" | "sendToThread">;

const SUMMARY = "Your answer was not delivered";

export const nukoTellUndelivered = Effect.fn("Nuko.tellUndelivered")(function* (
  threads: Threads,
  botThreadId: ThreadId,
  key: string,
  what: string,
) {
  const bot = yield* threads.getThreadShell(botThreadId);
  if (bot === null || bot.deletedAt !== null || bot.archivedAt !== null) return;
  const id = `nuko-undelivered:${key}`;
  yield* threads.sendToThread({
    projectId: bot.projectId,
    commandId: CommandId.make(id),
    threadId: botThreadId,
    messageId: MessageId.make(id),
    text: `${SUMMARY}: ${what}`,
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    notification: { source: { kind: "system" }, outcome: "updated", summary: SUMMARY },
    mode: "queue",
  });
});

export const nukoTellLinkedUndelivered = (
  threads: Threads,
  { botThreadId, requestId, environmentId, threadId, text }: NukoLinkedBotReply,
  refusal: string | undefined,
) =>
  nukoTellUndelivered(
    threads,
    botThreadId,
    requestId,
    `${
      refusal === undefined
        ? "the linked machine could not be reached for 24 hours"
        : `the linked machine refused it (${refusal})`
    }. It was for thread ${threadId}, environmentId ${environmentId}. Nothing sends it again by itself. If it still matters, send it with t3_thread_send or tell who waits for it. It began: "${text.slice(0, 200)}"`,
  ).pipe(
    Effect.as(true),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell a Bot that its answer was not delivered.", {
        botThreadId,
        cause,
      }).pipe(Effect.as(false)),
    ),
  );

export const nukoTellReplyFailed = (
  threads: Threads,
  botThreadId: ThreadId,
  runId: RunId,
  recipients: ReadonlyArray<string>,
) =>
  nukoTellUndelivered(
    threads,
    botThreadId,
    runId,
    `sending it failed several times. ${
      recipients.length === 0 ? "" : `It was for: ${recipients.join(", ")}. `
    }Nothing sends it again by itself. The answer is in your run ${runId}. If it still matters, send it with t3_thread_send.`,
  );
