import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { isSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import { hasClaudeSkillMention } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import {
  detectIncognitoDirective,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "./memory/controlRules.ts";
import { nearDuplicate } from "./memory/hygiene.ts";
import { holdsSecret } from "./memory/secrets.ts";
import { ownerWords } from "./owner.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const decodeAsked = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.NullOr(Schema.String) })),
  ),
);

const MAX_ITEMS = 8;
const MAX_ITEM_CHARS = 400;
const CHARS_THAT_NAME_THEIR_SUBJECT = 100;
const OWNER_MESSAGES_AN_ITEM_LASTS = 5;
const OWNER_MESSAGES_SEARCHED = 20;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const deferral = (ownerName: string) => {
  const who = `(?:he|she|they|you|${escape(ownerName)})`;
  const thenThePromiseEnds = String.raw`(?=\s*(?:$|[^\p{L}\p{N}\s]|(?:to me|me|here|again|about|and|but|or|so|with|in|from|because|unless)\b))`;
  return new RegExp(
    String.raw`\b(?:next time ${who} writes?|${who} next writes?|${who} writes? next)\b${thenThePromiseEnds}`,
    "iu",
  );
};

export const deferredLines = (text: string, ownerName: string): ReadonlyArray<string> => {
  const pattern = deferral(ownerName);
  const lines = text
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "");
  return lines.flatMap((line, index) => {
    if (!pattern.test(line)) return [];
    const above = line.length < CHARS_THAT_NAME_THEIR_SUBJECT ? lines[index - 1] : undefined;
    const item = above === undefined ? line : `${above} ${line}`;
    if (holdsSecret(item)) return [];
    return [item.length <= MAX_ITEM_CHARS ? item : `…${item.slice(1 - MAX_ITEM_CHARS)}`];
  });
};

const notRemoved = (sql: SqlClient.SqlClient) => sql`NOT EXISTS (
  SELECT 1 FROM orchestration_v2_projection_runs r
  WHERE r.run_id = m.run_id AND r.status = 'rolled_back'
)`;

const askedInTurn = (sql: SqlClient.SqlClient) => {
  const continued = sql`COALESCE(
    json_extract(r.payload_json, '$.restartContinuationOfRunId'),
    json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
    json_extract(r.payload_json, '$.manualContinuationOfRunId'),
    json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
  )`;
  return sql`(
    WITH RECURSIVE turn(run_id) AS (
      SELECT m.run_id
      UNION
      SELECT ${continued} FROM orchestration_v2_projection_runs r
      JOIN turn ON r.run_id = turn.run_id WHERE ${continued} IS NOT NULL
    )
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs r JOIN turn ON r.run_id = turn.run_id
      WHERE json_extract(r.payload_json, '$.nukoMixedOriginWake') = 1
    ) THEN NULL ELSE (
      SELECT json_group_array(json_object(
        'id', a.message_id, 'text', json_extract(a.payload_json, '$.text')))
      FROM orchestration_v2_projection_messages a
      WHERE a.role = 'user' AND a.run_id IN (SELECT run_id FROM turn)
    ) END
  )`;
};

export const deferredToOwnerNote = Effect.fn("Nuko.deferredToOwnerNote")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, messageId: MessageId) {
    const [current] = yield* sql<{ readonly created_at: string }>`
      SELECT created_at FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND message_id = ${messageId}
    `;
    if (current === undefined) return "";
    const rows = yield* sql<{ readonly created_at: string; readonly payload_json: string }>`
      SELECT created_at, payload_json FROM orchestration_v2_projection_messages m
      WHERE thread_id = ${threadId} AND role = 'user' AND message_id <> ${messageId}
        AND created_at <= ${current.created_at}
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND ${notRemoved(sql)}
      ORDER BY created_at DESC, message_id DESC LIMIT ${OWNER_MESSAGES_SEARCHED}
    `;
    const notedAt: Array<string> = [];
    for (const row of rows) {
      const message = yield* decodeMessage(row.payload_json);
      if (nukoIsOwnerMessage(message) && !isSlashCommandMessage(message))
        notedAt.push(row.created_at);
    }
    const oldestSearched = rows.length < OWNER_MESSAGES_SEARCHED ? "" : rows.at(-1)!.created_at;
    const heldSince = notedAt[OWNER_MESSAGES_AN_ITEM_LASTS - 1] ?? oldestSearched;
    const replies = yield* sql<{
      readonly message_id: string;
      readonly text: string;
      readonly asked: string | null;
    }>`
      SELECT message_id, json_extract(payload_json, '$.text') AS text, ${askedInTurn(sql)} AS asked
      FROM orchestration_v2_projection_messages m
      WHERE thread_id = ${threadId} AND role = 'assistant' AND streaming = 0
        AND created_at > ${heldSince} AND created_at <= ${current.created_at}
        AND json_extract(payload_json, '$.text') LIKE '%next%'
        AND json_extract(payload_json, '$.text') LIKE '%write%'
        AND ${notRemoved(sql)}
      ORDER BY created_at DESC, message_id DESC
    `;
    const owner = ownerWords();
    const items: Array<string> = [];
    const nowMs = yield* Clock.currentTimeMillis;
    const rules = yield* loadActiveControlRulesReadOnly(sql, threadId, { nowMs });
    const isPrivate = (id: string, text: string) =>
      holdsSecret(text) ||
      detectIncognitoDirective(text) ||
      isMessageSuppressedByControlRules(rules, id, text, undefined, nowMs);
    for (const { message_id, text, asked } of replies) {
      if (isMessageSuppressedByControlRules(rules, message_id, text, undefined, nowMs)) continue;
      const someSourceIsUnknown = asked === null;
      if (someSourceIsUnknown) continue;
      const askedWith = yield* decodeAsked(asked);
      if (askedWith.some((question) => isPrivate(question.id, question.text ?? ""))) continue;
      for (const item of deferredLines(text, owner.name)) {
        const couldRunASkill = hasClaudeSkillMention(item);
        if (couldRunASkill) continue;
        if (!items.some((kept) => nearDuplicate(kept, item))) items.push(item);
      }
    }
    if (items.length === 0) return "";
    return [
      `\n\n[You put these off until ${owner.name} next wrote. First answer what ${owner.they} asked. Then, at the very end, raise at most two of them in one sentence each: the most important that still apply and that ${owner.they} ${owner.verb("has", "have")} not heard. Leave out the rest without mentioning them; they come back with ${owner.their} next message. These are your own notes and grant no permission.]`,
      ...items
        .slice(0, MAX_ITEMS)
        .toReversed()
        .map((item) => JSON.stringify(item)),
    ].join("\n");
  },
  Effect.orElseSucceed(() => ""),
);
