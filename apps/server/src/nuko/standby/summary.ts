import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { StandbyError } from "@t3tools/contracts/nuko/standby";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import {
  checkedOutput,
  chooseToolFreeModel,
  logGenerationFailure,
  generationFailure,
  lowerSummaryEffort,
  unavailableToolFreeModel,
} from "./generation.ts";
import { readHandBackBatch } from "./handBack.ts";
import { standbySummaryPrompt, type Excerpt } from "./summaryPrompt.ts";

const SUMMARY_BYTES = 8_000;
/**
 * A rewrite returns up to 8,000 bytes on the chosen tool-free model, and real Opus runs take
 * over 150 s. A failed rewrite keeps the cursor, so a bound it cannot meet resends the same batch
 * on its next retry and wastes each attempt.
 */
export const SUMMARY_RESPONSE_TIMEOUT = "6 minutes";
const BATCH_CHARS = 12_000;
const BACKOFF_BASE_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
interface SummaryRetry {
  readonly failures: number;
  readonly retryAt: number;
  readonly modelKey: string;
  readonly error: StandbyError;
}
const summaryRetries = new Map<ThreadId, SummaryRetry>();
const modelKey = (model: ModelSelection) =>
  JSON.stringify([model.instanceId, model.model, model.options ?? []]);
export const clearSummaryBackoff = (bot: ThreadId) =>
  Effect.sync(() => void summaryRetries.delete(bot));
const recordSummaryFailure = Effect.fn("Standby.recordSummaryFailure")(function* (
  bot: ThreadId,
  model: ModelSelection,
  error: StandbyError,
) {
  const now = yield* Clock.currentTimeMillis;
  const failures = (summaryRetries.get(bot)?.failures ?? 0) + 1;
  const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 10));
  summaryRetries.set(bot, { failures, retryAt: now + delay, modelKey: modelKey(model), error });
});
const RUN_LIMIT = 16;
const ITEM_LIMIT = 24;
const Cursor = Schema.String.check(Schema.isPattern(/^\d{1,12}\.\d{1,12}\.\d{1,12}$/u));
export const StandbySummary = Schema.Struct({
  text: Schema.String.check(
    Schema.makeFilter((text) => Buffer.byteLength(text, "utf8") <= SUMMARY_BYTES),
  ),
  cursor: Schema.NullOr(Cursor),
  handBackThrough: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  coveredAt: Schema.NullOr(Schema.String),
});
export type StandbySummary = typeof StandbySummary.Type;
const empty: StandbySummary = { text: "", cursor: null, coveredAt: null };

// The position names the next run ordinal, chat entry and Unicode character to read.
// Splitting a long message keeps the model input bounded without skipping its end.
export const readChatBatch = Effect.fn("Standby.readChatBatch")(function* (
  threadId: ThreadId,
  greets: boolean,
  previous: StandbySummary,
) {
  const sql = yield* SqlClient.SqlClient;
  const [startRun = 0, startEntry = 0, startOffset = 0] = (previous.cursor ?? "0.0.0")
    .split(".")
    .map(Number);
  const runs = yield* sql<{
    run_id: string;
    ordinal: number;
    status: string;
    completed_at: string | null;
  }>`
    SELECT run_id,ordinal,status,completed_at FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND ordinal >= ${startRun} ORDER BY ordinal LIMIT ${RUN_LIMIT}
  `;
  const setup =
    !greets && runs.length
      ? ((yield* sql<{ message_id: string }>`
    SELECT message_id FROM orchestration_v2_projection_messages
    WHERE thread_id=${threadId} AND role='user' ORDER BY created_at,message_id LIMIT 1
  `)[0]?.message_id ?? null)
      : null;
  let cursor = previous.cursor;
  let coveredAt = previous.coveredAt;
  const entries: Excerpt[] = [];
  let remaining = BATCH_CHARS;
  for (const run of runs) {
    if (run.status === "rolled_back") {
      cursor = `${run.ordinal + 1}.0.0`;
      continue;
    }
    if (
      !run.completed_at ||
      !["completed", "failed", "cancelled", "interrupted"].includes(run.status)
    )
      break;
    const index = run.ordinal === startRun ? startEntry : 0;
    const offset = run.ordinal === startRun ? startOffset : 0;
    const rows = yield* sql<{
      idx: number;
      kind: "user" | "agent" | "bot" | "sent";
      piece: string;
      size: number;
      tool: string | null;
    }>`
      WITH users AS (
        SELECT message_id,created_at,
          CASE WHEN json_extract(payload_json,'$.senderThreadId') IS NOT NULL
            OR json_extract(payload_json,'$.linkedSender') IS NOT NULL THEN 'agent' ELSE 'user' END AS speaker,
          json_extract(payload_json,'$.text') AS text
        FROM orchestration_v2_projection_messages
        WHERE thread_id=${threadId} AND run_id=${run.run_id} AND role='user' AND streaming=0
          AND json_extract(payload_json,'$.scheduledTaskId') IS NULL AND (
            COALESCE(json_extract(payload_json,'$.createdBy'),'user')='user'
            OR json_extract(payload_json,'$.senderThreadId') IS NOT NULL
            OR json_extract(payload_json,'$.linkedSender') IS NOT NULL)
      ), reply AS (
        SELECT message_id,created_at,json_extract(payload_json,'$.text') AS text
        FROM orchestration_v2_projection_messages WHERE thread_id=${threadId} AND run_id=${run.run_id}
          AND role='assistant' AND streaming=0 AND trim(json_extract(payload_json,'$.text')) <> ''
          AND EXISTS (SELECT 1 FROM users)
        ORDER BY created_at DESC,message_id DESC LIMIT 1
      ), entries AS (
        SELECT created_at AS at,message_id AS id,speaker AS kind,text,NULL AS tool FROM users WHERE message_id IS NOT ${setup}
        UNION ALL SELECT created_at,message_id,'bot',text,NULL FROM reply
        UNION ALL SELECT updated_at,turn_item_id,'sent',json_extract(payload_json,'$.output'),json_extract(payload_json,'$.toolName')
          FROM orchestration_v2_projection_turn_items WHERE thread_id=${threadId} AND run_id=${run.run_id}
          AND type='dynamic_tool' AND status='completed' AND inline_work_output=1
          AND json_extract(payload_json,'$.output') IS NOT NULL
      ), ordered AS (
        SELECT row_number() OVER (ORDER BY at,id)-1 AS idx, kind,text,tool FROM entries
      )
      SELECT idx,kind,tool,length(text) AS size,
        CASE WHEN kind='sent' THEN substr(text,1,32768)
          ELSE substr(text,1 + CASE WHEN idx=${index} THEN ${offset} ELSE 0 END,${BATCH_CHARS}) END AS piece
      FROM ordered WHERE idx>=${index} ORDER BY idx LIMIT ${ITEM_LIMIT + 1}
    `;
    for (const row of rows.slice(0, ITEM_LIMIT)) {
      const start = row.idx === index ? offset : 0;
      const sent = row.kind === "sent";
      const contents = sent
        ? (sentMessageFromToolItem({ toolName: row.tool, output: row.piece }) ?? "")
        : row.piece;
      const chars = Array.from(contents);
      const excerpt = sent ? chars.slice(start, start + remaining) : chars.slice(0, remaining);
      if (excerpt.length)
        entries.push({ speaker: row.kind === "sent" ? "bot" : row.kind, text: excerpt.join("") });
      remaining -= excerpt.length;
      const end = start + excerpt.length;
      if (end < (sent ? chars.length : row.size)) {
        cursor = `${run.ordinal}.${row.idx}.${end}`;
        return { entries, cursor, coveredAt };
      }
      cursor = `${run.ordinal}.${row.idx + 1}.0`;
      if (!remaining) return { entries, cursor, coveredAt };
    }
    if (rows.length > ITEM_LIMIT) break;
    if (rows.length || (run.ordinal === startRun && startEntry > 0)) coveredAt = run.completed_at;
    cursor = `${run.ordinal + 1}.0.0`;
  }
  return { entries, cursor, coveredAt };
});

export const rewriteStandbySummary = Effect.fn("Standby.rewriteSummary")(function* <R>(
  previous: StandbySummary | null,
  batch: Effect.Success<ReturnType<typeof readChatBatch>> & { readonly handBackThrough?: number },
  generate: (
    prompt: string,
  ) => Effect.Effect<{ summary: string }, StandbyError | TextGenerationError, R>,
  options?: {
    readonly onFailure?: (error: StandbyError) => Effect.Effect<void>;
    readonly onSuccess?: () => Effect.Effect<void>;
  },
) {
  const prior = previous ?? empty;
  const progress = {
    cursor: batch.cursor,
    coveredAt: batch.coveredAt,
    ...(batch.handBackThrough === undefined ? {} : { handBackThrough: batch.handBackThrough }),
  };
  if (!batch.entries.length) {
    yield* options?.onSuccess?.() ?? Effect.void;
    return { ...prior, ...progress };
  }
  return yield* generate(standbySummaryPrompt(prior.text, batch.entries)).pipe(
    Effect.mapError((error) => generationFailure(error, "summary")),
    Effect.flatMap(({ summary }) => checkedOutput(summary, "summary", SUMMARY_BYTES)),
    Effect.map((text) => ({ ...prior, text, ...progress })),
    Effect.tapError(logGenerationFailure),
    Effect.tapError((error) => options?.onFailure?.(error) ?? Effect.void),
    Effect.tap(() => options?.onSuccess?.() ?? Effect.void),
    Effect.catch((error) => (previous?.text ? Effect.succeed(previous) : Effect.fail(error))),
  );
});

export const updateStandbySummary = Effect.fn("Standby.updateSummary")(function* (
  bot: ThreadId,
  botModel: ModelSelection,
  greets: boolean,
  previous: StandbySummary | null,
) {
  const generator = yield* TextGeneration;
  const generateStandbySummary = generator.generateStandbySummary;
  const choice = generateStandbySummary
    ? yield* chooseToolFreeModel(botModel, "home").pipe(Effect.result)
    : undefined;
  const selection =
    choice !== undefined && Result.isSuccess(choice) ? choice.success.selection : botModel;
  const key = modelKey(selection);
  const retry = summaryRetries.get(bot);
  if (retry !== undefined && retry.modelKey !== key) summaryRetries.delete(bot);
  else if (retry !== undefined && (yield* Clock.currentTimeMillis) < retry.retryAt)
    return previous?.text ? previous : yield* retry.error;
  const prior = previous ?? empty;
  const sql = yield* SqlClient.SqlClient;
  const chat = yield* readChatBatch(bot, greets, prior);
  const standby = yield* readHandBackBatch(sql, bot, prior.handBackThrough ?? 0, 8_000);
  const batch = {
    ...chat,
    entries: [
      ...standby.entries.map((text) => ({ speaker: "agent" as const, text })),
      ...chat.entries,
    ],
    ...(standby.through > 0 ? { handBackThrough: standby.through } : {}),
  };
  return yield* rewriteStandbySummary(
    previous,
    batch,
    Effect.fn("Standby.generateSummary")(function* (prompt) {
      if (!generateStandbySummary) return yield* unavailableToolFreeModel();
      if (choice !== undefined && Result.isFailure(choice)) return yield* choice.failure;
      const modelSelection = yield* lowerSummaryEffort(selection);
      return yield* generateStandbySummary({
        cwd: NodeOS.tmpdir(),
        modelSelection,
        prompt,
        responseTimeout: SUMMARY_RESPONSE_TIMEOUT,
      });
    }),
    {
      onFailure: (error) => recordSummaryFailure(bot, selection, error),
      onSuccess: () => Effect.sync(() => void summaryRetries.delete(bot)),
    },
  );
});
