// oxlint-disable effecttsgo/global-date-in-effect -- A read-only diagnostic CLI.
import * as NodeUtil from "node:util";

import type { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { orderBehindMessages } from "../src/nuko/constitution/carriedOrder.ts";
import { answeredCardsOf, decisionOnCard } from "../src/nuko/constitution/pullRequestYes.ts";
import {
  parsePullRequestId,
  pullRequestsAskedIn,
  readTypedAnswer,
} from "../src/nuko/constitution/yesText.ts";
import { nukoIsOwnerMessage } from "../src/nuko/ownerMessage.ts";

const DAY_MS = 24 * 3_600_000;
const { values } = NodeUtil.parseArgs({
  options: { db: { type: "string" }, days: { type: "string", default: "14" } },
});
if (values.db === undefined) throw new Error("Pass --db with a copy of statev2.sqlite.");

const CARD_YES = /\b(?:yes|merge|ship|go ahead|do it|approved?|sure|ok(?:ay)?)\b/iu;
const CARD_NO = /\b(?:no|not|don't|wait|hold|later|cancel|close|leave)\b/iu;

const count = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const since = Date.now() - Number(values.days) * DAY_MS;
  const rows = yield* sql<Parameters<typeof answeredCardsOf>[0][number]>`
    SELECT question_id, bot_thread_id, created_at, question, options_json, status, answer_json,
      answered_at, answered_by_bot_id, source_key, shared_json
    FROM nuko_bot_questions WHERE draft_json IS NULL
  `;
  const answered = answeredCardsOf(rows);
  const saidOn = ({ answer, options }: (typeof answered)[number]) =>
    [
      ...("option" in answer ? [answer.option] : "options" in answer ? answer.options : []).map(
        (index) => options[index]?.label ?? "",
      ),
      "text" in answer ? (answer.text ?? "") : "",
    ].join(" ");
  const typed = (yield* sql<{ readonly payload_json: string; readonly created_at: string }>`
    SELECT message.payload_json, message.created_at
    FROM orchestration_v2_projection_messages AS message
    WHERE message.role = 'user' AND message.created_at > ${new Date(since - 14 * DAY_MS).toISOString()}
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
      AND message.thread_id IN (SELECT DISTINCT bot_thread_id FROM nuko_bot_questions)
  `).flatMap(({ payload_json, created_at }) => {
    const message = JSON.parse(payload_json) as OrchestrationV2ConversationMessage;
    return nukoIsOwnerMessage(message)
      ? [{ text: message.text, bot: message.threadId, atMs: Date.parse(created_at) }]
      : [];
  });

  let cards = 0;
  let before = 0;
  let after = 0;
  let onUnchangedCommit = 0;
  for (const row of rows) {
    const askedAt = Date.parse(row.created_at);
    if (askedAt < since || row.status === "shared" || row.status === "remote") continue;
    const subject = row.source_key?.startsWith("subject:github.com/")
      ? parsePullRequestId(
          `https://${row.source_key.slice("subject:".length).replace("#", "/pull/")}`,
        )
      : null;
    const named = pullRequestsAskedIn(row.question) ?? [];
    const asked = [...(subject !== null && named.length === 0 ? [subject] : []), ...named];
    if (asked.length === 0) continue;
    cards += 1;
    const earlier = answered.filter(
      (card) => card.questionId !== row.question_id && card.answeredAtMs < askedAt,
    );
    const verdicts = asked.map(({ repository, number }) => {
      const about = earlier
        .filter(
          (card) =>
            card.sourceKey === `subject:github.com/${repository}#${number}` ||
            (pullRequestsAskedIn(card.question) ?? []).some(
              (one) =>
                one.number === number &&
                (one.repository === null || repository === null || one.repository === repository),
            ),
        )
        .toSorted((left, right) => right.answeredAtMs - left.answeredAtMs);
      const last = about[0];
      if (last === undefined || CARD_NO.test(saidOn(last)) || !CARD_YES.test(saidOn(last)))
        return "new" as const;
      const pullRequest = { repository: repository ?? "unnamed/unnamed", number };
      const decisions = [
        ...about.flatMap((card) => {
          const read = decisionOnCard(card, pullRequest);
          return read === undefined || (read.bare && !card.bots.includes(row.bot_thread_id))
            ? []
            : [{ ...read, atMs: card.answeredAtMs }];
        }),
        ...typed.flatMap(({ text, bot, atMs }) => {
          const read = atMs < askedAt ? readTypedAnswer(text, [], pullRequest) : undefined;
          return read === undefined ||
            read === "stop" ||
            read === "hold" ||
            (read.bare && bot !== row.bot_thread_id)
            ? []
            : [{ ...read, atMs }];
        }),
      ].toSorted((left, right) => right.atMs - left.atMs);
      if (decisions[0]?.verdict !== "yes") return "again" as const;
      return decisions[0].coversLater ? ("covered" as const) : ("same commit" as const);
    });
    if (verdicts.includes("new")) continue;
    before += 1;
    if (verdicts.includes("again")) after += 1;
    else if (verdicts.includes("same commit")) onUnchangedCommit += 1;
  }

  const launches = yield* sql<{
    readonly bot_thread_id: string;
    readonly started_at: string;
  }>`
    SELECT bot_thread_id, started_at FROM nuko_open_work
    WHERE by_owner = 0 AND task_body IS NULL AND id NOT LIKE 'launch:%'
      AND started_at > ${new Date(since).toISOString()}
  `;
  let lostOrders = 0;
  for (const launch of launches) {
    const messages = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_messages
      WHERE role = 'user' AND thread_id = ${launch.bot_thread_id} AND run_id = (
        SELECT run_id FROM orchestration_v2_projection_runs
        WHERE thread_id = ${launch.bot_thread_id}
          AND json_extract(payload_json, '$.startedAt') <= ${launch.started_at}
        ORDER BY ordinal DESC LIMIT 1)
    `;
    const order = yield* orderBehindMessages(
      sql,
      launch.bot_thread_id as ThreadId,
      messages.map(
        ({ payload_json }) => JSON.parse(payload_json) as OrchestrationV2ConversationMessage,
      ),
    );
    if (order !== undefined) lostOrders += 1;
  }
  process.stdout.write(
    [
      `Last ${values.days} days`,
      `cards that ask for a merge: ${cards}`,
      `asked again after a yes, before: ${before}`,
      `asked again after a yes, with the new rule: ${after}`,
      `  of the ${before - after} it avoids, only if the commit was unchanged: ${onUnchangedCommit}`,
      `workers recorded as not ordered: ${launches.length}`,
      `  of them launched from an ordered job's own updates: ${lostOrders}`,
      "",
    ].join("\n"),
  );
});

await Effect.runPromise(
  count.pipe(Effect.provide(NodeSqliteClient.layer({ filename: values.db, readonly: true }))),
);
