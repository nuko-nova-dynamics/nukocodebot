import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadBotConfig } from "@t3tools/contracts/bots";
import {
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { isSlashCommandMessage } from "../../../orchestration-v2/ContextHandoffDelivery.ts";
import { insertSave } from "../../botChat/store.ts";
import * as BotMemory from "../BotMemory.ts";
import type { MemorySettings } from "../config.ts";
import { parseMemoryCorrection, saveOwnerCorrection } from "../corrections.ts";
import {
  isMessageSuppressedByControlRules,
  isOffTheRecord,
  listActiveControlRules,
} from "../controlRules.ts";
import type { MemoryEngine } from "../engines.ts";
import { detectExternalUntrustedSources } from "../provenance.ts";
import { holdsSecret } from "../secrets.ts";
import { chatLine, isNeverLearned, isTrivialObserveMessage, typedByOwner } from "../turnMemory.ts";
import { takeHeld } from "./held.ts";
import { learners } from "./learners.ts";
import { keepsItsAnswerOut, runsOfTheTurn } from "./turnRuns.ts";
import { wasLeftUndecided } from "./undecided.ts";
import { wasNotRead } from "./unread.ts";

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeIds = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeBotConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadBotConfig));

export const ownerCorrectionSaveId = (messageId: string) => `owner-correction-${messageId}`;

const messagesOfTheTurn = (sql: SqlClient.SqlClient, runId: RunId) => sql<{
  readonly payload_json: string;
  readonly not_read: number;
}>`
  WITH turn AS (
    SELECT * FROM orchestration_v2_projection_messages
    WHERE run_id IN ${runsOfTheTurn(sql, sql`${runId}`)}
  )
  SELECT payload_json, ${sql.literal(wasNotRead("turn"))} AS not_read FROM turn
  WHERE (role = 'user' AND NOT ${sql.literal(wasLeftUndecided("turn"))}) OR message_id = (
    SELECT message_id FROM turn WHERE role = 'assistant' AND streaming = 0
    ORDER BY created_at DESC, message_id DESC LIMIT 1
  )
  ORDER BY created_at, message_id
`;

const replyBefore = Effect.fn("Nuko.replyBefore")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  message: OrchestrationV2ConversationMessage,
) {
  const turn = runsOfTheTurn(sql, sql.literal("reply.run_id"));
  const [row] = yield* sql<{
    readonly payload_json: string;
    readonly asked: string;
    readonly undecided: number;
  }>`
    SELECT reply.payload_json,
      (SELECT json_group_array(asked.message_id) FROM orchestration_v2_projection_messages asked
        WHERE asked.run_id IN ${turn} AND asked.role = 'user') AS asked,
      EXISTS (SELECT 1 FROM orchestration_v2_projection_messages asked
        WHERE asked.run_id IN ${turn} AND ${keepsItsAnswerOut(sql, "asked", "reply.run_id")}) AS undecided
    FROM orchestration_v2_projection_messages reply
    WHERE reply.thread_id = ${threadId} AND reply.role = 'assistant' AND reply.streaming = 0
      AND reply.created_at < ${DateTime.formatIso(message.createdAt)}
    ORDER BY reply.created_at DESC, reply.message_id DESC LIMIT 1
  `;
  if (row === undefined || row.undecided === 1) return undefined;
  if ((yield* decodeIds(row.asked)).some(isOffTheRecord)) return undefined;
  return (yield* decodeMessage(row.payload_json)).text;
});

const botConfigOf = Effect.fn("Nuko.botConfigOf")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [row] = yield* sql<{ readonly config: string | null }>`
    SELECT json_extract(payload_json, '$.botConfig') AS config
    FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
  `;
  return row?.config == null ? undefined : yield* decodeBotConfig(row.config);
});

const learnCorrection = Effect.fn("Nuko.learnCorrection")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  message: OrchestrationV2ConversationMessage,
  settings: MemorySettings,
  engines: ReadonlyArray<MemoryEngine>,
) {
  const botConfig = yield* botConfigOf(sql, threadId);
  if (botConfig === undefined) return;
  const memory = BotMemory.make(settings, () => Effect.succeed(botConfig), { engines });
  const reply = yield* replyBefore(sql, threadId, message);
  yield* saveOwnerCorrection({
    botThreadId: threadId,
    messageText: message.text,
    messageId: message.id,
    priorBotReply: reply === undefined || holdsSecret(reply) ? undefined : reply,
    memory: {
      remember: Effect.fnUntraced(function* (bot, text, saveId, until, options) {
        const receipt = yield* memory.remember(bot, text, saveId, until, options);
        yield* insertSave(sql, {
          save_id: ownerCorrectionSaveId(message.id),
          bot_thread_id: bot,
          created_at: DateTime.formatIso(yield* DateTime.now),
          memory: "own",
          text,
          hindsight_bank: receipt.hindsightBank ?? null,
          destinations: receipt.destinations,
          knowledge_id: receipt.knowledgeId ?? null,
          rule_proposal_id: null,
          hindsight_document: null,
        }).pipe(Effect.ignoreCause({ log: true }));
      }),
    },
  });
});

const isCorrection = (message: OrchestrationV2ConversationMessage) =>
  !isSlashCommandMessage(message) &&
  !holdsSecret(message.text) &&
  detectExternalUntrustedSources(message.text).length === 0 &&
  parseMemoryCorrection(message.text) !== null;

export const nukoLearnTurn = Effect.fn("Nuko.learnTurn")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  readLate?: MessageId | undefined,
) {
  const { settings, engines } = learners();
  const engineList = engines();
  const ofTheTurn = yield* Effect.forEach(
    yield* messagesOfTheTurn(sql, runId),
    ({ payload_json, not_read }) =>
      Effect.map(decodeMessage(payload_json), (message) => ({ message, notRead: not_read === 1 })),
  );
  const turn = ofTheTurn.flatMap(({ message, notRead }) =>
    notRead && !isOffTheRecord(message.id) ? [] : [message],
  );
  const fromOwner = turn.filter(typedByOwner);
  const mayLearn = fromOwner.filter(
    (message) =>
      !isOffTheRecord(message.id) &&
      !isNeverLearned(message) &&
      (readLate === undefined || message.id === readLate),
  );
  for (const message of fromOwner) {
    const record = takeHeld(message.id);
    if (mayLearn.includes(message)) yield* record;
  }

  const rules = listActiveControlRules(threadId);
  const isSuppressed = ({ id, text }: OrchestrationV2ConversationMessage) =>
    isMessageSuppressedByControlRules(rules, id, text);
  const answersSomethingPrivate = fromOwner.some(
    (message) => isOffTheRecord(message.id) || holdsSecret(message.text) || isSuppressed(message),
  );
  const reply = answersSomethingPrivate
    ? undefined
    : turn.findLast(({ role }) => role === "assistant");
  const saysSomething = [...mayLearn, ...(reply === undefined ? [] : [reply])].some(
    ({ text }) => !isTrivialObserveMessage(text),
  );
  const lines = [
    ...mayLearn.map((message) => chatLine(message, "owner")),
    ...(reply === undefined || mayLearn.length === 0 ? [] : [chatLine(reply, "bot")]),
  ];
  if (lines.length > 0 && saysSomething)
    yield* Effect.forEach(engineList, ({ observe }) => observe?.(threadId, lines) ?? Effect.void, {
      concurrency: "unbounded",
      discard: true,
    });

  if (engineList.length === 0) return;
  for (const message of mayLearn.filter((one) => isCorrection(one) && !isSuppressed(one)))
    yield* learnCorrection(sql, threadId, message, settings, engineList);
});
