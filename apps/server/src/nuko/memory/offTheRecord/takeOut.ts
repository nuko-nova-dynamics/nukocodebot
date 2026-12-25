import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { NukoBotChat } from "../../botChat/BotChatService.ts";
import { deleteForgottenRecallCases } from "../../rsi/store.ts";
import { parseMemoryCorrection } from "../corrections.ts";
import { invalidateTurnRecallCache } from "../engines.ts";
import { turnRecallQuery } from "../turnMemory.ts";
import { learners } from "./learners.ts";
import { ownerCorrectionSaveId } from "./learnTurn.ts";
import { runsThatAnswer } from "./turnRuns.ts";

interface Said {
  readonly id: string;
  readonly text: string;
  readonly runId: string | null;
}

const words = (text: string) => text.replace(/\s+/gu, " ").trim();

const answersTo = (sql: SqlClient.SqlClient, messages: ReadonlyArray<Said>) => {
  const runIds = messages.flatMap(({ runId }) => runId ?? []);
  return runIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly id: string }>`
        SELECT message_id AS id FROM orchestration_v2_projection_messages
        WHERE run_id IN ${runsThatAnswer(sql, runIds)} AND role = 'assistant'
      `.pipe(Effect.map((rows) => rows.map(({ id }) => id)));
};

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
  const searchedFor = new Set(messages.map(({ text }) => turnRecallQuery(text).trim()));
  const said = messages.map(({ text }) => words(text)).filter((text) => text !== "");
  yield* deleteForgottenRecallCases(sql, threadId, (stored) => {
    const quoted = words(stored);
    return (
      quoted !== "" && (searchedFor.has(stored) || said.some((text) => text.startsWith(quoted)))
    );
  }).pipe(Effect.ignore);
  invalidateTurnRecallCache(threadId, "own");
  return [...kept, ...corrections].flat();
});
