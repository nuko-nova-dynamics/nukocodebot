import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import type { NukoLinkedBotReply } from "./botChat/linkedReply.ts";
import { nukoWaitsInPausedQueue } from "./pausedQueue.ts";

type Threads = Pick<
  ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords" | "sendToThread"
>;

const SUMMARY = "Your answer may not have arrived";
const NOTICE = "nuko-undelivered:";
const TOLD_FOR_MS = 24 * 60 * 60_000;

const tellBot = Effect.fn("Nuko.tellBotOfLostAnswer")(
  function* (threads: Threads, botThreadId: ThreadId, key: string, what: string) {
    const bot = yield* threads.getThreadShell(botThreadId);
    if (bot === null || bot.deletedAt !== null || bot.archivedAt !== null) return true;
    const { runs } = yield* threads.getThreadRecords(botThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const noticeWouldUndoAStop = runs.some(nukoWaitsInPausedQueue);
    if (noticeWouldUndoAStop) return false;
    const id = `${NOTICE}${key}`;
    yield* threads.sendToThread({
      projectId: bot.projectId,
      commandId: CommandId.make(id),
      threadId: botThreadId,
      messageId: MessageId.make(id),
      text: `${SUMMARY}: ${what} Nothing sends it again by itself. If it still matters, check there with t3_thread_read whether it arrived before you send it with t3_thread_send.`,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "system" }, outcome: "updated", summary: SUMMARY },
      mode: "queue",
    });
    return true;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell a Bot that its answer may not have arrived.", {
      cause,
    }).pipe(Effect.as(false)),
  ),
);

export type NukoGaveUp = "refused" | "unreachable";

export const nukoTellLinkedUndelivered = (
  threads: Threads,
  { botThreadId, requestId, environmentId, threadId, text }: NukoLinkedBotReply,
  why: NukoGaveUp,
) =>
  tellBot(
    threads,
    botThreadId,
    requestId,
    `${
      why === "refused"
        ? "the linked machine refused it."
        : "the linked machine did not confirm it for 24 hours."
    } It was for thread ${threadId}, environmentId ${environmentId}, and began: "${text.slice(0, 200)}".`,
  );

export const nukoTellFailedReplies = Effect.fn("Nuko.tellFailedReplies")(function* (
  sql: SqlClient,
  threads: Threads,
) {
  const since = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - TOLD_FOR_MS),
  );
  const failed = yield* sql<{ readonly thread_id: string; readonly run_id: string }>`
    SELECT thread_id, json_extract(payload_json, '$.runId') AS run_id
    FROM orchestration_v2_effect_outbox AS effect
    WHERE status = 'failed' AND effect_type = 'nuko.bot-reply' AND completed_at >= ${since}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS notice
        WHERE notice.message_id = ${NOTICE} || json_extract(effect.payload_json, '$.runId')
      )
  `;
  yield* Effect.forEach(
    failed,
    ({ thread_id, run_id }) =>
      tellBot(
        threads,
        ThreadId.make(thread_id),
        run_id,
        `sending it to those who asked in your run ${RunId.make(run_id)} failed several times.`,
      ),
    { discard: true },
  );
});
