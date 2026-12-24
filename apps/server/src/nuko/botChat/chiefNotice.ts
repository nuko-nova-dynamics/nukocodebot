import type { OrchestrationV2Run, RunId, ThreadId } from "@t3tools/contracts";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoIsChiefQuestionWake } from "./answerMessage.ts";

export const nukoChiefNoticesNext = (
  queued: ReadonlyArray<OrchestrationV2Run>,
  ownerMessageIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationV2Run> => {
  const placeOf = (run: OrchestrationV2Run) =>
    nukoIsChiefQuestionWake(run.userMessageId)
      ? 1
      : ownerMessageIds.has(run.userMessageId) && run.queueHeld !== true
        ? 0
        : 2;
  return queued.some((run) => placeOf(run) === 1)
    ? queued.toSorted((left, right) => placeOf(left) - placeOf(right))
    : queued;
};

export interface NukoQueuedChiefNotice {
  readonly chiefId: ThreadId;
  readonly runId: RunId;
}

export const listNoticesNoLongerInReview = (sql: SqlClient.SqlClient) =>
  sql<NukoQueuedChiefNotice>`
    SELECT run.thread_id AS "chiefId", run.run_id AS "runId"
    FROM orchestration_v2_projection_runs AS run
    JOIN orchestration_v2_projection_messages AS message ON message.run_id = run.run_id
    WHERE run.status = 'queued' AND message.message_id LIKE 'nuko-chief-question:%'
      AND NOT EXISTS (
        SELECT 1 FROM nuko_bot_questions AS card
        WHERE card.question_id = substr(message.message_id, length('nuko-chief-question:') + 1)
          AND card.status = 'open' AND card.chief_review_bot_id IS NOT NULL
      )
  `;
