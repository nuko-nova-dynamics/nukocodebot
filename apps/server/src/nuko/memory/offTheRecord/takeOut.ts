import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { NukoBotChat } from "../../botChat/BotChatService.ts";
import { findSave } from "../../botChat/store.ts";
import { deleteForgottenRecallCases } from "../../rsi/store.ts";
import { banksForBot } from "../banks.ts";
import { parseMemoryCorrection } from "../corrections.ts";
import { type ForgetResult, invalidateTurnRecallCache } from "../engines.ts";
import { turnRecallQuery } from "../turnMemory.ts";
import { learners } from "./learners.ts";
import { ownerCorrectionSaveId } from "./learnTurn.ts";
import { runsThatAnswer } from "./turnRuns.ts";

interface Said {
  readonly id: string;
  readonly text: string;
}

const NOT_CONFIRMED = "it could not be confirmed as deleted";
const NO_CASES_YET = /no such table: nuko_rsi_live_eval_cases/u;

const words = (text: string) => text.replace(/\s+/gu, " ").trim();

const answersTo = (sql: SqlClient.SqlClient, messages: ReadonlyArray<Said>) => {
  const ids = messages.map(({ id }) => id);
  return sql<{ readonly id: string }>`
    SELECT message_id AS id FROM orchestration_v2_projection_messages
    WHERE run_id IN ${runsThatAnswer(sql, ids)} AND role = 'assistant'
  `.pipe(Effect.map((rows) => rows.map(({ id }) => id)));
};

const takeOutCorrection = Effect.fnUntraced(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, { id, text }: Said) {
    const saveId = ownerCorrectionSaveId(id);
    if ((yield* findSave(sql, saveId)) !== null) {
      const chat = yield* Effect.serviceOption(NukoBotChat);
      if (Option.isNone(chat)) return [`a saved correction: ${NOT_CONFIRMED}`];
      const { kept } = yield* chat.value.undo({ threadId, saveId });
      return kept.map(({ engine, reason }) => `a saved correction in ${engine}: ${reason}`);
    }
    const { settings, engines } = learners();
    const savedWithoutARecord = {
      saveId,
      bot: threadId,
      memory: "own" as const,
      text,
      hindsightBank: settings.hindsight && banksForBot(settings.hindsight, threadId)?.own,
    };
    const unconfirmed: ForgetResult = { removed: false, reason: NOT_CONFIRMED };
    const results = yield* Effect.forEach(
      engines().filter(({ save }) => save !== undefined),
      ({ name, forget }) =>
        (forget?.(savedWithoutARecord) ?? Effect.succeed(unconfirmed)).pipe(
          Effect.map((result) =>
            result.removed ? [] : [`a saved correction in ${name}: ${result.reason}`],
          ),
        ),
      { concurrency: "unbounded" },
    );
    return results.flat();
  },
  Effect.orElseSucceed(() => [`a saved correction: ${NOT_CONFIRMED}`]),
);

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
  const corrections = yield* Effect.forEach(
    messages.filter(({ text }) => parseMemoryCorrection(text) !== null),
    (message) => takeOutCorrection(sql, threadId, message),
  );
  const searchedFor = new Set(messages.map(({ text }) => turnRecallQuery(text).trim()));
  const said = messages.map(({ text }) => words(text)).filter((text) => text !== "");
  const recallCases = yield* deleteForgottenRecallCases(sql, threadId, (stored) => {
    const quoted = words(stored);
    return (
      quoted !== "" && (searchedFor.has(stored) || said.some((text) => text.startsWith(quoted)))
    );
  }).pipe(
    Effect.as([]),
    Effect.catchCause((cause) =>
      Effect.succeed(
        NO_CASES_YET.test(Cause.pretty(cause)) ? [] : [`a recall test case: ${NOT_CONFIRMED}`],
      ),
    ),
  );
  invalidateTurnRecallCache(threadId, "own");
  return [...kept, ...corrections, recallCases].flat();
});
