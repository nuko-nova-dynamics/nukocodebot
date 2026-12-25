// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 to notice when an answered message changes.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { ownerMessageWithholdsMerge } from "../constitution/lineage.ts";
import type { OwnerAnswer, OwnerMessage, RememberedAnswer } from "./ownerAnswers.ts";

const hashOf = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export interface AnsweredFor {
  readonly botThreadId: ThreadId;
  readonly pullRequest: string;
  readonly jobKey: string;
}

export const ensureMergeAnswersTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_merge_answers (
    bot_thread_id TEXT NOT NULL,
    pull_request TEXT NOT NULL,
    message_id TEXT NOT NULL,
    job_key TEXT NOT NULL,
    means TEXT NOT NULL,
    job TEXT,
    seems_about TEXT,
    said_hash TEXT NOT NULL,
    answered_at_ms INTEGER NOT NULL,
    PRIMARY KEY (bot_thread_id, pull_request, message_id)
  )
`;

export const saveMergeAnswers = Effect.fn("Nuko.saveMergeAnswers")(function* (
  sql: SqlClient.SqlClient,
  { botThreadId, pullRequest, jobKey }: AnsweredFor,
  answers: ReadonlyArray<RememberedAnswer>,
  replacesAll = false,
) {
  const now = yield* Clock.currentTimeMillis;
  yield* sql`DELETE FROM nuko_merge_answers WHERE answered_at_ms < ${now - KEPT_MS}`;
  const messageIds = answers.map(({ messageId }) => messageId);
  if (replacesAll || messageIds.length > 0)
    yield* sql`
      DELETE FROM nuko_merge_answers
      WHERE bot_thread_id = ${botThreadId} AND pull_request = ${pullRequest}
        ${replacesAll ? sql`` : sql`AND ${sql.in("message_id", messageIds)}`}
    `;
  const rows = answers.map((answer): Record<string, unknown> => ({
    bot_thread_id: botThreadId,
    pull_request: pullRequest,
    message_id: answer.messageId,
    job_key: jobKey,
    means: answer.means,
    job: answer.job ?? null,
    seems_about: answer.seemsAbout ?? null,
    said_hash: answer.saidHash,
    answered_at_ms: now,
  }));
  if (Arr.isReadonlyArrayNonEmpty(rows))
    yield* sql`INSERT OR REPLACE INTO nuko_merge_answers ${sql.insert(rows)}`;
});

export const readMergeAnswers = Effect.fn("Nuko.readMergeAnswers")(function* (
  sql: SqlClient.SqlClient,
  { botThreadId, pullRequest, jobKey }: AnsweredFor,
) {
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{
    readonly message_id: string;
    readonly means: OwnerAnswer["means"];
    readonly job: string | null;
    readonly seems_about: string | null;
    readonly said_hash: string;
  }>`
    SELECT message_id, means, job, seems_about, said_hash FROM nuko_merge_answers
    WHERE bot_thread_id = ${botThreadId} AND pull_request = ${pullRequest} AND job_key = ${jobKey}
      AND answered_at_ms >= ${now - KEPT_MS}
  `;
  return rows.map((row): RememberedAnswer => ({
    messageId: row.message_id,
    means: row.means,
    saidHash: row.said_hash,
    ...(row.job === null ? {} : { job: row.job }),
    ...(row.seems_about === null ? {} : { seemsAbout: row.seems_about }),
  }));
});

export const joinAnswers = (
  messages: ReadonlyArray<OwnerMessage>,
  given: ReadonlyArray<OwnerAnswer>,
  remembered: ReadonlyArray<RememberedAnswer>,
) => {
  const listed = new Map<string, OwnerMessage>(messages.map((message) => [message.id, message]));
  const now = given.filter(({ messageId }) => listed.has(messageId));
  const answeredNow = new Set(now.map(({ messageId }) => messageId));
  const kept = remembered.flatMap(({ saidHash, ...answer }): ReadonlyArray<OwnerAnswer> => {
    const message = listed.get(answer.messageId);
    return message !== undefined &&
      saidHash === hashOf(message.text) &&
      !answeredNow.has(answer.messageId) &&
      answer.means !== "unclear" &&
      !ownerMessageWithholdsMerge(message.text)
      ? [answer]
      : [];
  });
  return {
    now,
    toKeep: now.map((answer): RememberedAnswer => ({
      ...answer,
      saidHash: hashOf(listed.get(answer.messageId)!.text),
    })),
    kept,
    all: [...now, ...kept],
    notListed: given.map(({ messageId }) => messageId).filter((id) => !listed.has(id)),
  };
};
