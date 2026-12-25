import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type NukoChainConfig, nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type {
  OrchestrationEffectV2,
  PendingOrchestrationEffectV2,
} from "../../orchestration-v2/EffectOutbox.ts";
import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import { toldNothing } from "../wakeNews.ts";
import { nukoContinues } from "./sharedTurn.ts";

const LATER_RUNS = 100;
export const BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE = { minutes: 2 };
const WORKER_WAITS_AT_MOST = Duration.hours(24);
const SECOND_LOOKS = { minimum: Duration.minutes(2), maximum: Duration.hours(1) };

export const nukoBotReplyEffect = (
  run: { readonly runId: RunId; readonly threadId: ThreadId },
  lookAgainAt?: DateTime.Utc,
) => {
  const id = `effect:nuko.bot-reply:${run.runId}${lookAgainAt === undefined ? "" : `:${DateTime.formatIso(lookAgainAt)}`}`;
  return {
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId: run.threadId,
    request: { type: "nuko.bot-reply", runId: run.runId },
    ...(lookAgainAt === undefined ? {} : { availableAt: lookAgainAt }),
  } satisfies PendingOrchestrationEffectV2;
};

export const nukoLookAgain = (
  eventSink: Pick<EventSinkV2Shape, "writeWithEffects">,
  effect: Pick<OrchestrationEffectV2, "id" | "availableAt">,
  run: { readonly runId: RunId; readonly threadId: ThreadId },
) => ({
  isFirst: effect.id === nukoBotReplyEffect(run).id,
  due: DateTime.makeUnsafe(effect.availableAt),
  at: (when: DateTime.Utc) =>
    eventSink
      .writeWithEffects({ events: [], effects: [nukoBotReplyEffect(run, when)] })
      .pipe(Effect.asVoid),
});

export const nukoResumeIsDue = (sql: SqlClient.SqlClient, runId: RunId) =>
  sql`
    SELECT 1 FROM orchestration_v2_effect_outbox
    WHERE effect_id = ${`effect:restart-continuation:${runId}`} AND status IN ('pending', 'running')
  `.pipe(Effect.map((rows) => rows.length > 0));

export const nukoEndedUnfinished = (run: OrchestrationV2Run) => {
  const takenBackFromTheQueue = run.startedAt === null && nukoContinues(run) === undefined;
  return (
    run.completedAt !== null &&
    (run.status === "failed" ||
      run.status === "interrupted" ||
      (run.status === "cancelled" && !takenBackFromTheQueue))
  );
};

export const nukoCarriedOn = Effect.fn("Nuko.carriedOn")(function* (
  sql: SqlClient.SqlClient,
  runId: RunId,
) {
  const continued = yield* sql<{ readonly turn: number }>`
    SELECT ${runId} IN (
      json_extract(later.payload_json, '$.restartContinuationOfRunId'),
      json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
      json_extract(later.payload_json, '$.manualContinuationOfRunId')
    ) IS 1 AS turn
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_runs AS later
      ON later.thread_id = run.thread_id AND later.ordinal > run.ordinal
    WHERE run.run_id = ${runId} AND ${runId} IN (
      json_extract(later.payload_json, '$.restartContinuationOfRunId'),
      json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
      json_extract(later.payload_json, '$.manualContinuationOfRunId'),
      json_extract(later.payload_json, '$.backgroundContinuationOfRunId')
    )
  `;
  if (continued.some(({ turn }) => turn === 1)) return "by a turn";
  if (yield* nukoResumeIsDue(sql, runId)) return "soon";
  return continued.length > 0 ? "by its work" : "by nothing";
});

export const nukoReaderEnded = Effect.fn("Nuko.readerEnded")(function* (
  sql: SqlClient.SqlClient,
  reader: RunId,
) {
  const turn = yield* sql<{ readonly runId: RunId; readonly how: string }>`
    WITH RECURSIVE turn(run_id, thread_id, ordinal, status) AS (
      SELECT run_id, thread_id, ordinal, status
      FROM orchestration_v2_projection_runs WHERE run_id = ${reader}
      UNION
      SELECT later.run_id, later.thread_id, later.ordinal, later.status
      FROM turn
      JOIN orchestration_v2_projection_runs AS later
        ON later.thread_id = turn.thread_id AND later.ordinal > turn.ordinal
          AND turn.run_id IN (
            json_extract(later.payload_json, '$.restartContinuationOfRunId'),
            json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
            json_extract(later.payload_json, '$.manualContinuationOfRunId')
          )
    )
    SELECT run_id AS runId, CASE
      WHEN status IN ('completed', 'rolled_back') THEN 'over'
      WHEN status IN ${toldNothing(sql)} THEN 'failed'
      ELSE 'live' END AS how
    FROM turn ORDER BY ordinal DESC
  `;
  const last = turn[0];
  if (last === undefined || turn.some(({ how }) => how === "over")) return "having read it";
  if (last.how === "live" || (yield* nukoResumeIsDue(sql, last.runId))) return "not yet";
  return "without use";
});

export const nukoWhyUnanswered = Effect.fn("Nuko.whyUnanswered")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  bot: OrchestrationV2ThreadShell,
  run: OrchestrationV2Run,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  look: ReturnType<typeof nukoLookAgain> | undefined,
) {
  const { runs } = yield* threads.getThreadRecords(bot.id, ["runs"], {
    latestRunLimit: LATER_RUNS,
  });
  if (runs.some((later) => nukoContinues(later) === run.id)) return undefined;
  const hitItsLimit = latestRootProviderFailure(run, turnItems)?.class === "usage_limit";
  if (look !== undefined) {
    const now = yield* DateTime.now;
    const steerMayMoveOn = turnItems.some(
      (item) => item.type === "user_message" && item.runId === run.id && item.status === "pending",
    );
    const cutByARestart = run.status === "cancelled";
    const mayContinue =
      cutByARestart ||
      steerMayMoveOn ||
      (run.status === "failed" &&
        (hitItsLimit ||
          run.restartContinuationOfRunId !== undefined ||
          (nukoIsBot<NukoChainConfig>(bot) && bot.botConfig.backupModel !== undefined)));
    const serverWasDown = DateTime.isGreaterThan(
      now,
      DateTime.addDuration(look.due, BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE),
    );
    if ((look.isFirst || serverWasDown) && mayContinue)
      return yield* look.at(DateTime.addDuration(now, BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE));
    const resume = bot.limitRecovery;
    if (resume?.autoResume === true && resume.runId === run.id) {
      const resetAt = DateTime.makeUnsafe(resume.resetAt);
      const due = DateTime.addDuration(
        bot.snoozedUntil == null ? resetAt : DateTime.max(resetAt, bot.snoozedUntil),
        BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE,
      );
      if (DateTime.isGreaterThan(due, now))
        return yield* look.at(DateTime.min(due, DateTime.addDuration(now, { hours: 1 })));
    }
  }
  if (hitItsLimit) return "it reached its usage limit";
  if (run.status === "failed") return "its turn failed";
  return run.status === "cancelled" && run.startedAt !== null
    ? "its turn was cut off"
    : "its turn was stopped";
});

export const nukoWorkerIsToldBy = (turn: OrchestrationV2Run) =>
  DateTime.addDuration(turn.completedAt ?? turn.requestedAt, WORKER_WAITS_AT_MOST);

export const nukoLookWhenWorkIsOver = Effect.fn("Nuko.lookWhenWorkIsOver")(function* (
  look: ReturnType<typeof nukoLookAgain> | undefined,
  run: OrchestrationV2Run,
  atTheLatest: DateTime.Utc,
) {
  if (look === undefined) return;
  const now = yield* DateTime.now;
  const since = DateTime.distance(run.completedAt ?? now, now);
  const next = DateTime.addDuration(now, Duration.clamp(since, SECOND_LOOKS));
  yield* look.at(DateTime.min(next, atTheLatest));
});

export const nukoTurnsAfter = Effect.fn("Nuko.turnsAfter")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  turn: Pick<OrchestrationV2Run, "threadId" | "ordinal">,
) {
  for (let latestRunLimit = 1; ;) {
    const { runs } = yield* threads.getThreadRecords(turn.threadId, ["runs"], { latestRunLimit });
    const turnsSince = Math.max(...runs.map(({ ordinal }) => ordinal), 0) - turn.ordinal;
    const hasUnreadTurns = turnsSince > latestRunLimit;
    if (!hasUnreadTurns) return runs.filter(({ ordinal }) => ordinal > turn.ordinal);
    latestRunLimit = turnsSince;
  }
});
