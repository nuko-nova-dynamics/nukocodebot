import { nukoIsBot } from "@t3tools/contracts";
import {
  CommandId,
  type RuntimeRequestId,
  type ThreadId,
  type MilestoneEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { nukoAsksAbout, nukoChangeApprovalQuestions } from "./approvalQuestions.ts";
import { ownerWords } from "./owner.ts";

/**
 * The watch update a Bot gets when one of its workers waits on a permission approval. Upstream's
 * says the owner answers it in the Bot's chat; in Nuko the Bot answers it with t3_bot_approval.
 */
export const nukoWorkerApprovalWake = (thread: string | null, threadId: string | null): string => {
  const owner = ownerWords();
  return `${thread}: waits for an approval. Read it with t3_bot_approval (action list) and answer it (threadId ${threadId}), or ask ${owner.name} first if it is ${owner.their} call.`;
};

/** Milestones the Bot wake reactor hears beyond upstream's: an approval a Bot asked about ending. */
export const NUKO_WAKE_MILESTONES = ["thread.input_resolved"] as const satisfies ReadonlyArray<
  MilestoneEvent["type"]
>;

type InputResolved = Extract<MilestoneEvent, { readonly type: "thread.input_resolved" }>;

/** The watch update for an approval the Bot handed to the owner, once it is answered or lapses. */
export const nukoAnsweredWake = (
  thread: string | null,
  event: InputResolved,
  asked: boolean,
): string => {
  const outcome =
    event.resolution === "resolved"
      ? "was answered"
      : event.resolution === "expired"
        ? "lapsed"
        : "was cancelled";
  return asked
    ? `${thread}: the approval you asked ${ownerWords().name} about ${outcome}. It is no longer yours to answer; follow the thread from here.`
    : `${thread}: an approval ${outcome}.`;
};

export const nukoAnsweredNotification = (
  name: string,
  detail: string,
  event?: Pick<InputResolved, "resolution">,
): OrchestrationV2Notification => ({
  source: { kind: "system" },
  outcome: "updated",
  summary:
    event?.resolution === "expired"
      ? `No answer in time, so ${name} didn't do this`
      : event?.resolution === "cancelled"
        ? `${name}'s approval was cancelled`
        : `${name}'s approval was answered`,
  detail,
});

/**
 * The Bots that asked the owner about the approval `event` ends: answered, lapsed or cancelled. It
 * wakes them, whichever Bot the worker is under by now, and their questions about it close here.
 */
export const nukoWakesOnAnswer = Effect.fnUntraced(function* <E, R>(
  event: MilestoneEvent,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
) {
  if (
    event.type !== "thread.input_resolved" ||
    (event.kind !== "approval" && event.kind !== "user_input")
  )
    return [];
  if (event.threadId === null) return [];
  const request = { threadId: event.threadId, requestId: event.requestId };
  const isAnswered = nukoAsksAbout(request);
  const open = (yield* projectionStore
    .listApprovalQuestions()
    .pipe(Effect.orElseSucceed(() => []))).filter(isAnswered);
  const worker = yield* projectionStore
    .findThread(event.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  const botId = worker?.groupedUnderThreadId;
  // Nobody answered before it lapsed: the Bot's chat says so plainly until the owner clears it.
  if (
    event.resolution === "expired" &&
    worker !== null &&
    botId != null &&
    (event.kind === "approval" || open.length > 0)
  )
    yield* recordLapse(threads, botId, {
      ...request,
      title: worker.title,
      at: event.occurredAt,
    });
  const asked: Array<ThreadId> = [];
  for (const { botId: askerId } of open)
    yield* nukoChangeApprovalQuestions(
      projectionStore.findThread(askerId).pipe(
        Effect.map((bot) =>
          nukoIsBot(bot) && bot.deletedAt === null ? (bot.botConfig.approvalQuestions ?? []) : [],
        ),
        Effect.orElseSucceed(() => []),
      ),
      (rest) =>
        threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(
            `nuko-approval-answered:${askerId}:${request.threadId}:${request.requestId}`,
          ),
          threadId: askerId,
          nukoApprovalQuestions: rest,
        }),
      (questions) => {
        if (questions.some(isAnswered)) asked.push(askerId);
        return questions.filter((question) => !isAnswered(question));
      },
    ).pipe(Effect.ignoreCause({ log: true }));
  return asked;
});

const recordLapse = <E, R>(
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
  botId: ThreadId,
  lapse: { threadId: ThreadId; requestId: RuntimeRequestId; title: string; at: string },
) =>
  threads
    .dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-approval-lapsed:${lapse.threadId}:${lapse.requestId}`),
      threadId: botId,
      nukoBotChain: {
        addApprovalLapse: {
          ...lapse,
          title: (lapse.title.trim() || "A worker").slice(0, 200),
        },
      },
    })
    .pipe(Effect.ignoreCause({ log: true }));

/** How far back startup looks for approvals its recovery expired. */
const LAPSE_BACKFILL_MS = 15 * 60_000;

/**
 * Startup recovery expires the approvals a restart cut off before the milestone stream is heard,
 * so their notices come from the projection: each Bot worker's approval that lapsed just now.
 */
export const nukoBackfillApprovalLapses = Effect.fnUntraced(function* <E, R>(
  sql: SqlClient.SqlClient,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
) {
  const since = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - LAPSE_BACKFILL_MS),
  );
  // The same kinds the milestone stream calls approvals (OrchestrationMilestones inputKind).
  const rows = yield* sql<{
    readonly requestId: RuntimeRequestId;
    readonly threadId: ThreadId;
    readonly resolvedAt: string;
  }>`
    SELECT runtime_request_id AS "requestId", thread_id AS "threadId", resolved_at AS "resolvedAt"
    FROM orchestration_v2_projection_runtime_requests
    WHERE status = 'expired'
      AND resolved_at >= ${since}
      AND kind IN ('command', 'file-read', 'file-change', 'permission')
  `;
  for (const row of rows) {
    const worker = yield* projectionStore
      .findThread(row.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const botId = worker?.groupedUnderThreadId;
    if (worker == null || botId == null) continue;
    const bot = yield* projectionStore.findThread(botId).pipe(Effect.orElseSucceed(() => null));
    if (!nukoIsBot(bot)) continue;
    if ((bot.botConfig.approvalLapses ?? []).some((lapse) => lapse.requestId === row.requestId))
      continue;
    yield* recordLapse(threads, botId, {
      threadId: row.threadId,
      requestId: row.requestId,
      title: worker.title,
      at: row.resolvedAt,
    });
  }
});
