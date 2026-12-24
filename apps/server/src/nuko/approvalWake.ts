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
import { nukoChangeApprovalQuestions } from "./approvalQuestions.ts";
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
  isWorker: boolean,
): string => {
  const outcome =
    event.resolution === "resolved"
      ? "was answered"
      : event.resolution === "expired"
        ? "lapsed"
        : "was cancelled";
  return isWorker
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
 * Whether `event` is an approval a Bot asked the owner about being answered, lapsing or cancelled.
 * Such an event wakes the Bot, which waits for it; its question closes here, so the list never
 * labels a later request with it.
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
    return false;
  if (event.threadId === null) return false;
  return yield* approvalEnded({ ...event, threadId: event.threadId }, projectionStore, threads);
});

const approvalEnded = Effect.fnUntraced(function* <E, R>(
  event: Pick<InputResolved, "requestId" | "kind" | "resolution" | "occurredAt"> & {
    readonly threadId: ThreadId;
  },
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
) {
  const worker = yield* projectionStore
    .findThread(event.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  const botId = worker?.groupedUnderThreadId;
  if (worker == null || botId == null) return false;
  const isAnswered = (question: { readonly threadId: string; readonly requestId: string }) =>
    question.threadId === event.threadId && question.requestId === event.requestId;
  const bot = yield* projectionStore.findThread(botId).pipe(Effect.orElseSucceed(() => null));
  if (!nukoIsBot(bot)) return false;
  const tellLapse =
    event.resolution === "expired"
      ? recordLapse(threads, botId, {
          threadId: event.threadId,
          requestId: event.requestId,
          title: worker.title,
          at: event.occurredAt,
        })
      : Effect.void;
  let asked = false;
  yield* nukoChangeApprovalQuestions(
    projectionStore.findThread(botId).pipe(
      Effect.map((now) => (nukoIsBot(now) ? (now.botConfig.approvalQuestions ?? []) : [])),
      Effect.orElseSucceed(() => []),
    ),
    // The question is the only record that the owner was asked, so it goes after the notice.
    (rest) =>
      Effect.andThen(
        tellLapse,
        threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`nuko-approval-answered:${event.threadId}:${event.requestId}`),
          threadId: botId,
          nukoApprovalQuestions: rest,
        }),
      ),
    (questions) => {
      asked = questions.some(isAnswered);
      return questions.filter((question) => !isAnswered(question));
    },
  ).pipe(Effect.ignoreCause({ log: true }));
  if (event.kind === "approval" && !asked) yield* tellLapse.pipe(Effect.ignoreCause({ log: true }));
  return asked;
});

const recordLapse = <E, R>(
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
  botId: ThreadId,
  lapse: { threadId: ThreadId; requestId: RuntimeRequestId; title: string; at: string },
) =>
  threads.dispatch({
    type: "thread.metadata.update",
    commandId: CommandId.make(`nuko-approval-lapsed:${lapse.threadId}:${lapse.requestId}`),
    threadId: botId,
    nukoBotChain: {
      addApprovalLapse: {
        ...lapse,
        title: (lapse.title.trim() || "A worker").slice(0, 200),
      },
    },
  });

/**
 * How far back startup looks. Recovery ends a request when the server starts, so this only has to
 * outlast starts that failed before the notices went out. Each notice is recorded once.
 */
const ENDED_BACKFILL_MS = 7 * 24 * 60 * 60_000;

/**
 * Startup recovery expires the approvals a restart cut off before the milestone stream is heard,
 * so the projection says which requests of a Bot's workers ended.
 */
export const nukoBackfillApprovalLapses = Effect.fnUntraced(function* <E, R>(
  sql: SqlClient.SqlClient,
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threads: {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E, R>;
  },
) {
  const since = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - ENDED_BACKFILL_MS),
  );
  // The same kinds the milestone stream calls approvals (OrchestrationMilestones inputKind).
  const rows = yield* sql<{
    readonly requestId: RuntimeRequestId;
    readonly threadId: ThreadId;
    readonly kind: string;
    readonly resolution: "expired" | "cancelled";
    readonly occurredAt: string;
  }>`
    SELECT runtime_request_id AS "requestId", thread_id AS "threadId", kind,
      status AS "resolution", resolved_at AS "occurredAt"
    FROM orchestration_v2_projection_runtime_requests
    WHERE status IN ('expired', 'cancelled')
      AND resolved_at >= ${since}
      AND kind IN ('command', 'file-read', 'file-change', 'permission', 'user_input')
  `;
  for (const row of rows)
    yield* approvalEnded(
      { ...row, kind: row.kind === "user_input" ? "user_input" : "approval" },
      projectionStore,
      threads,
    );
});
