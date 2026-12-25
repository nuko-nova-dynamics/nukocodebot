import {
  CommandId,
  type EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { makeNukoQuietNotices } from "./wakeNews.ts";
import type { NukoLinkedBotReply } from "./botChat/linkedReply.ts";
import { NukoBotReplyNotDeliveredError, nukoDeliverBotReply } from "./botChat/replyToSender.ts";
import { nukoBotReplyEffect } from "./botChat/unfinishedTurn.ts";
import { nukoErrorReason } from "./errorReason.ts";
import { ownerWords } from "./owner.ts";

type Threads = Pick<
  ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords" | "sendToThread" | "dispatch"
>;

const NOTICE = "nuko-undelivered:";
const TOLD_FOR_MS = 24 * 60 * 60_000;
const RETRIED_FOR_MS = 15 * 60_000;
const NOT_REACHED = /did not reach ([^\n(]+) \(/u;
const isNotDelivered = Schema.is(NukoBotReplyNotDeliveredError);

const tellBot = Effect.fn("Nuko.tellBotOfLostAnswer")(
  function* (
    threads: Threads,
    botThreadId: ThreadId,
    id: string,
    what: string,
    kind: "answer" | "message" = "answer",
    next = "If it still matters, check there with t3_thread_read whether it arrived before you send it with t3_thread_send.",
  ) {
    const summary = `Your ${kind} may not have arrived`;
    const bot = yield* threads.getThreadShell(botThreadId);
    if (bot === null || bot.deletedAt !== null || bot.archivedAt !== null) return true;
    const { runs } = yield* threads.getThreadRecords(botThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const noticeWouldUndoAStop = runs.some(({ queueHeld }) => queueHeld === true);
    if (noticeWouldUndoAStop) return false;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId: botThreadId,
      messageId: MessageId.make(id),
      text: `${summary}: ${what} Nothing sends it again by itself. ${next}`,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "system" }, outcome: "updated", summary },
      dispatchMode: { type: "queue_after_active" },
    });
    return true;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell a Bot that its answer or message may not have arrived.", {
      cause,
    }).pipe(Effect.as(false)),
  ),
);

export type NukoGaveUp = "refused" | "unreachable" | "above-modes";

export const nukoTellRelayLost = (
  threads: Threads,
  relay: {
    readonly id: string;
    readonly sender: ThreadId;
    readonly bot: ThreadId;
    readonly botName: string;
    readonly environmentId: EnvironmentId;
    readonly start: string;
    readonly expired: boolean;
  },
) =>
  tellBot(
    threads,
    relay.sender,
    relay.id,
    `${
      relay.expired
        ? "the linked machine did not confirm it within 24 hours."
        : "the link it was waiting for has ended."
    } It was for the Bot ${relay.botName} (threadId ${relay.bot}, environmentId ${relay.environmentId}) and began: "${relay.start}".`,
    "message",
  );

export const nukoTellLinkedUndelivered = (
  threads: Threads,
  { botThreadId, requestId, environmentId, threadId, text }: NukoLinkedBotReply,
  why: NukoGaveUp,
) =>
  tellBot(
    threads,
    botThreadId,
    `${NOTICE}${requestId}`,
    `${
      why === "refused"
        ? "the linked machine refused it."
        : why === "above-modes"
          ? "that thread runs in broader modes than your messages to it may use, so the linked machine refused it."
          : "the linked machine did not confirm it for 24 hours."
    } It was for thread ${threadId}, environmentId ${environmentId}, and began: "${text.slice(0, 200)}".`,
    "answer",
    why === "above-modes"
      ? `Sending it with t3_thread_send is refused too. If it still matters, tell ${ownerWords().name}, who can pass it on in that thread.`
      : undefined,
  );

export const nukoRetryFailedReplies = Effect.fn("Nuko.retryFailedReplies")(function* (
  sql: SqlClient.SqlClient,
  threads: Threads,
) {
  const since = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - TOLD_FOR_MS),
  );
  const failed = yield* sql<{
    readonly effect_id: string;
    readonly thread_id: string;
    readonly run_id: string;
    readonly completed_at: string;
    readonly last_error: string | null;
  }>`
    SELECT effect_id, thread_id, json_extract(payload_json, '$.runId') AS run_id, completed_at,
      last_error
    FROM orchestration_v2_effect_outbox AS effect
    WHERE status = 'failed' AND effect_type = 'nuko.bot-reply' AND completed_at >= ${since}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS notice
        WHERE notice.message_id = ${NOTICE} || json_extract(effect.payload_json, '$.runId')
      )
  `.pipe(NodeSqliteClient.readOnly);
  for (const { effect_id, thread_id, run_id, completed_at, last_error } of failed) {
    const botThreadId = ThreadId.make(thread_id);
    const runId = RunId.make(run_id);
    const who = NOT_REACHED.exec(last_error ?? "")?.[1] ?? "those who asked";
    if ((yield* Clock.currentTimeMillis) - Date.parse(completed_at) >= RETRIED_FOR_MS) {
      yield* tellBot(
        threads,
        botThreadId,
        `${NOTICE}${run_id}`,
        `sending the answer of your run ${runId} to ${who} failed for 15 minutes. Answers of that run that already wait for a linked machine are sent separately.`,
      );
      continue;
    }
    const run = { runId, threadId: botThreadId };
    const sent = yield* Effect.exit(
      nukoDeliverBotReply(threads, botThreadId, runId, {
        late: true,
        quiet: makeNukoQuietNotices(sql),
        look: {
          isFirst: effect_id === nukoBotReplyEffect(run).id,
          due: DateTime.makeUnsafe(completed_at),
          at: (when) =>
            sql`
              UPDATE orchestration_v2_effect_outbox
              SET effect_id = ${nukoBotReplyEffect(run, when).id}, status = 'pending', attempt_count = 0, available_at = ${DateTime.formatIso(when)},
                completed_at = NULL, last_error = NULL
              WHERE effect_id = ${effect_id} AND status = 'failed'
            `.pipe(Effect.orDie, Effect.asVoid),
        },
      }),
    );
    if (sent._tag === "Success") {
      yield* sql`
        UPDATE orchestration_v2_effect_outbox SET status = 'succeeded', last_error = NULL
        WHERE effect_id = ${effect_id} AND status = 'failed'
      `;
      continue;
    }
    const error = Cause.squash(sent.cause);
    yield* sql`
      UPDATE orchestration_v2_effect_outbox
      SET last_error = ${isNotDelivered(error) ? error.message : `The answer did not reach ${who} (${nukoErrorReason(error)}).`}
      WHERE effect_id = ${effect_id} AND status = 'failed'
    `;
  }
});
