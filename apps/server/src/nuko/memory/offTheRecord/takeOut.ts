import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { NukoBotChat } from "../../botChat/BotChatService.ts";
import { deleteForgottenRecallCases } from "../../rsi/store.ts";
import { parseMemoryCorrection } from "../corrections.ts";
import { invalidateTurnRecallCache } from "../engines.ts";
import { learners } from "./learners.ts";
import { ownerCorrectionSaveId } from "./learnTurn.ts";

interface Said {
  readonly id: string;
  readonly text: string;
  readonly runId: string | null;
}

const answersTo = (sql: SqlClient.SqlClient, messages: ReadonlyArray<Said>) => {
  const runIds = messages.flatMap(({ runId }) => runId ?? []);
  return runIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly id: string }>`
        SELECT DISTINCT m.message_id AS id
        FROM orchestration_v2_projection_runs own
        CROSS JOIN orchestration_v2_projection_runs answering
          ON answering.thread_id = own.thread_id AND answering.ordinal >= own.ordinal
          AND answering.ordinal <= COALESCE((
            SELECT done.ordinal FROM orchestration_v2_projection_runs done
            WHERE done.thread_id = own.thread_id AND done.ordinal >= own.ordinal
              AND +done.status = 'completed'
            ORDER BY done.ordinal LIMIT 1
          ), own.ordinal)
        CROSS JOIN orchestration_v2_projection_messages m ON m.run_id = answering.run_id
        WHERE ${sql.in("own.run_id", runIds)} AND m.role = 'assistant'
      `.pipe(Effect.map((rows) => rows.map(({ id }) => id)));
};

const words = (text: string) => text.replace(/\s+/gu, " ").trim();

export const takeOutOfMemory = Effect.fn("Nuko.takeOutOfMemory")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  messages: ReadonlyArray<Said>,
) {
  if (messages.length === 0) return [];
  const ids = [...messages.map(({ id }) => id), ...(yield* answersTo(sql, messages))];
  const kept = yield* Effect.forEach(
    learners().engines(),
    ({ name, unlearn }) =>
      unlearn === undefined
        ? Effect.succeed([])
        : unlearn(threadId, ids).pipe(
            Effect.map((result) => (result.removed ? [] : [`${name}: ${result.reason}`])),
          ),
    { concurrency: "unbounded" },
  );
  const chat = yield* Effect.serviceOption(NukoBotChat);
  const corrections = yield* Effect.forEach(
    messages.filter(({ text }) => parseMemoryCorrection(text) !== null),
    ({ id }) =>
      Option.isNone(chat)
        ? Effect.succeed([])
        : chat.value.undo({ threadId, saveId: ownerCorrectionSaveId(id) }).pipe(
            Effect.map(({ kept: left }) =>
              left.map(({ engine, reason }) => `a saved correction in ${engine}: ${reason}`),
            ),
            Effect.orElseSucceed(() => []),
          ),
  );
  const said = messages.map(({ text }) => words(text)).filter((text) => text !== "");
  yield* deleteForgottenRecallCases(sql, threadId, (stored) => {
    const query = words(stored);
    return query !== "" && said.some((text) => text.startsWith(query));
  }).pipe(Effect.ignore);
  invalidateTurnRecallCache(threadId, "own");
  return [...kept, ...corrections].flat();
});
