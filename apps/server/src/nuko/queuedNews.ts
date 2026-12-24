import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql/SqlClient";

import { foldedReplyLinesOf, makeBotWakeBatch } from "./botWakeBatch.ts";
import { nukoCheckBackCanWait } from "./checkBacks/ended.ts";
import { checkBackOfWake } from "./checkBacks/store.ts";
import { nukoBotReadTheEnd, nukoEndedRunOf } from "./readAnswers.ts";
import { NUKO_UPDATE_PREFIX, nukoTakesUpdates } from "./waitingUpdate.ts";
import { noticeForLater } from "./wakeNews.ts";

const WorkerKey = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
const decodeWorkerKey = Schema.decodeUnknownSync(WorkerKey);

const botReadEveryEnd = Effect.fn("Nuko.botReadEveryEnd")(function* (
  sql: SqlClient,
  botThreadId: ThreadId,
  batchId: string,
) {
  const updates = yield* makeBotWakeBatch(sql).delivers(batchId);
  const now = yield* Clock.currentTimeMillis;
  for (const { key, worker } of updates) {
    const runId = nukoEndedRunOf(key, botThreadId);
    if (worker === null || runId === undefined) return false;
    const [, workerThreadId] = decodeWorkerKey(worker);
    if (!(yield* nukoBotReadTheEnd(sql, botThreadId, ThreadId.make(workerThreadId), runId, now)))
      return false;
  }
  return updates.length > 0;
});

export const nukoQueuedNewsIsOver = Effect.fn("Nuko.queuedNewsIsOver")(
  function* (
    sql: SqlClient,
    run: OrchestrationV2Run,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) {
    const message = messages.find(({ id }) => id === run.userMessageId);
    if (message?.notification === undefined) return false;
    if (nukoTakesUpdates(run, message))
      return (
        foldedReplyLinesOf(message.text).length === 0 &&
        (yield* botReadEveryEnd(
          sql,
          run.threadId,
          run.userMessageId.slice(NUKO_UPDATE_PREFIX.length),
        ))
      );
    const checkBack = yield* checkBackOfWake(sql, run.userMessageId);
    if (checkBack === undefined || !(yield* nukoCheckBackCanWait(sql, checkBack))) return false;
    yield* noticeForLater(sql, run.threadId, `check-back:${checkBack.checkBackId}`, message.text);
    return true;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not check whether queued news is over.", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);
