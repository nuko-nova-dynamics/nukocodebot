import {
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type OrchestrationV2ConversationMessage,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { nukoIsQuestionAnswerMessage } from "@t3tools/shared/nuko/chatCards";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { answersHeldCard } from "../botChat/heldCards.ts";
import {
  type ContinuationRecordsReader,
  nukoLoadRunHumanReplies,
} from "../notifications/messagedKind.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { evaluateSingleOwnerMessage } from "./lineage.ts";
import { OWNER_ONLY_EFFECTS, type OwnerOnlyEffect } from "../pullRequests/mergeGate.ts";
import { isPrivateTurn, type ShownHold } from "./mergeHold.ts";
import {
  asksAbout,
  asksForAnswer,
  effectsNamedIn,
  isClearYes,
  ownWords,
  type AskedText,
  type PullRequestId,
  readCardAnswer,
  readTypedAnswer,
  type TextDecision,
} from "./yesText.ts";

type Message = OrchestrationV2ConversationMessage;

const DAY_MS = 24 * 60 * 60_000;
const TYPED_DAYS = 14;

export interface PullRequestDecision {
  readonly verdict: "yes" | "no";
  readonly atMs: number;
  readonly bareSinceMs?: number;
  readonly coversLater: boolean;
  readonly effects: ReadonlyArray<OwnerOnlyEffect>;
  readonly allowedBaseBranches: ReadonlyArray<string>;
  readonly shown: ShownHold;
}

interface CardRow {
  readonly question_id: string;
  readonly bot_thread_id: string;
  readonly created_at: string;
  readonly question: string;
  readonly options_json: string;
  readonly status: string;
  readonly answer_json: string | null;
  readonly answered_at: string | null;
  readonly answered_by_bot_id: string | null;
  readonly source_key: string | null;
  readonly shared_json: string | null;
}

export interface AnsweredCard {
  readonly questionId: string;
  readonly bots: ReadonlyArray<string>;
  readonly createdAtMs: number;
  readonly answeredAtMs: number;
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly answer: NukoBotQuestionAnswer;
  readonly sourceKey: string | null;
}

interface RemoteCard {
  readonly card?: {
    readonly questionId: string;
    readonly createdAt: string;
    readonly status: string;
    readonly question: string;
    readonly options: ReadonlyArray<NukoBotQuestionOption>;
    readonly answer?: NukoBotQuestionAnswer;
    readonly answeredBy?: unknown;
    readonly answeredAt?: string;
  };
}

const subjectKeyOf = ({ repository, number }: PullRequestId) =>
  `subject:github.com/${repository}#${number}`;

const cardOfRow = (row: CardRow): (AnsweredCard & { readonly rank: number }) | undefined => {
  try {
    if (row.status === "remote") {
      const card = (JSON.parse(row.shared_json ?? "{}") as RemoteCard).card;
      return card?.status !== "answered" ||
        card.answer === undefined ||
        card.answeredBy !== undefined ||
        card.answeredAt === undefined
        ? undefined
        : {
            rank: 1,
            questionId: card.questionId,
            bots: [],
            createdAtMs: Date.parse(card.createdAt),
            answeredAtMs: Date.parse(card.answeredAt),
            question: card.question,
            options: card.options,
            answer: card.answer,
            sourceKey: row.source_key,
          };
    }
    if (row.answer_json === null || row.answered_at === null || row.answered_by_bot_id !== null)
      return undefined;
    const original =
      row.status === "shared"
        ? (JSON.parse(row.shared_json ?? "{}") as { readonly questionId?: string }).questionId
        : undefined;
    return {
      rank: row.status === "shared" ? 2 : 0,
      questionId: original ?? row.question_id,
      bots: [row.bot_thread_id],
      createdAtMs: Date.parse(row.created_at),
      answeredAtMs: Date.parse(row.answered_at),
      question: row.question,
      options: JSON.parse(row.options_json) as ReadonlyArray<NukoBotQuestionOption>,
      answer: JSON.parse(row.answer_json) as NukoBotQuestionAnswer,
      sourceKey: row.source_key,
    };
  } catch {
    return undefined;
  }
};

export const answeredCardsOf = (rows: ReadonlyArray<CardRow>): ReadonlyArray<AnsweredCard> => {
  const cards = new Map<string, AnsweredCard & { readonly rank: number }>();
  for (const row of rows) {
    const card = cardOfRow(row);
    if (card === undefined) continue;
    const known = cards.get(card.questionId);
    const best = known === undefined || card.rank < known.rank ? card : known;
    cards.set(card.questionId, { ...best, bots: [...(known?.bots ?? []), ...card.bots] });
  }
  return [...cards.values()];
};

const readCards = (sql: SqlClient.SqlClient, { number }: PullRequestId, subject: string) =>
  sql<CardRow>`
    SELECT question_id, bot_thread_id, created_at, question, options_json, status, answer_json,
      answered_at, answered_by_bot_id, source_key, shared_json
    FROM nuko_bot_questions
    WHERE draft_json IS NULL AND status IN ('answered', 'shared', 'remote')
      AND (source_key = ${subject} OR instr(question, ${`${number}`}) > 0
        OR instr(options_json, ${`${number}`}) > 0
        OR (status = 'remote' AND instr(shared_json, ${`${number}`}) > 0))
  `.pipe(Effect.map(answeredCardsOf));

const pickedOf = ({ answer, options }: AnsweredCard) =>
  ("option" in answer ? [answer.option] : "options" in answer ? answer.options : []).flatMap(
    (index) => (options[index] === undefined ? [] : [options[index]]),
  );
const typedOf = ({ answer }: AnsweredCard) =>
  "text" in answer && typeof answer.text === "string" ? ownWords(answer.text) : "";

const quoted = (text: string) => text.replace(/^/gmu, "> ");

const evaluateCard = (card: AnsweredCard) => {
  const picked = pickedOf(card);
  const typed = typedOf(card);
  const options = picked.map(
    ({ label, detail }) => `A. ${label}${detail === undefined ? "" : `\n${detail}`}`,
  );
  return evaluateSingleOwnerMessage(
    options.length === 0
      ? `${quoted(card.question)}\n\n${typed}`
      : `${quoted(card.question)}\n>\n${quoted(options.join("\n"))}\n\n${picked.map(() => "A").join(", ")}\n${typed}`,
  );
};

export const decisionOnCard = (
  card: AnsweredCard,
  pullRequest: PullRequestId,
): (TextDecision & { readonly allowedBaseBranches: ReadonlyArray<string> }) | undefined => {
  const { mergeWithheld, allowedBaseBranches } = evaluateCard(card);
  const read = readCardAnswer(
    {
      question: card.question,
      labels: card.options.map(({ label }) => label),
      picked: pickedOf(card).map(({ label }) => label),
      typed: typedOf(card),
      withheld: mergeWithheld,
    },
    pullRequest,
    card.sourceKey === subjectKeyOf(pullRequest),
  );
  return read === undefined ? undefined : { ...read, allowedBaseBranches };
};

const repositoriesWith = Effect.fn("NukoPullRequestYes.repositoriesWith")(function* (
  sql: SqlClient.SqlClient,
  number: number,
) {
  const linked = yield* sql<{ readonly repository: string | null }>`
    SELECT DISTINCT lower(json_extract(link.value, '$.repository')) AS repository
    FROM orchestration_v2_projection_threads AS thread,
      json_each(thread.payload_json, '$.pullRequests') AS link
    WHERE instr(thread.payload_json, ${`/pull/${number}"`}) > 0
      AND json_extract(link.value, '$.number') = ${number}
  `.pipe(Effect.orElseSucceed(() => []));
  const subjects = yield* sql<{ readonly source_key: string }>`
    SELECT DISTINCT source_key FROM nuko_bot_questions
    WHERE source_key LIKE ${`subject:github.com/%#${number}`}
  `;
  return new Set([
    ...linked.flatMap(({ repository }) => (repository === null ? [] : [repository])),
    ...subjects.map(({ source_key }) =>
      source_key.slice("subject:github.com/".length, source_key.lastIndexOf("#")),
    ),
  ]);
});

const askedAboutIt = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  atMs: number,
  pullRequest: PullRequestId,
) {
  const at = DateTime.formatIso(DateTime.makeUnsafe(atMs));
  const since = DateTime.formatIso(DateTime.makeUnsafe(atMs - DAY_MS));
  const number = `${pullRequest.number}`;
  const rows = yield* sql`
    SELECT 1 FROM nuko_bot_questions
    WHERE bot_thread_id = ${botThreadId} AND created_at < ${at}
      AND (source_key = ${subjectKeyOf(pullRequest)} OR instr(question, ${number}) > 0)
    UNION ALL
    SELECT 1 FROM orchestration_v2_projection_messages
    WHERE thread_id = ${botThreadId} AND created_at < ${at} AND created_at > ${since}
      AND instr(payload_json, ${number}) > 0
    UNION ALL
    SELECT 1 FROM orchestration_v2_projection_turn_items
    WHERE type = 'dynamic_tool' AND instr(payload_json, ${number}) > 0
      AND run_id IN (SELECT run_id FROM orchestration_v2_projection_messages
        WHERE thread_id = ${botThreadId} AND created_at < ${at} AND created_at > ${since})
    LIMIT 1
  `;
  return rows.length > 0;
});

export const askedBefore = Effect.fn("NukoPullRequestYes.askedBefore")(function* <E>(
  sql: SqlClient.SqlClient,
  threads: ContinuationRecordsReader<E>,
  botThreadId: ThreadId,
  atMs: number,
  pullRequest?: PullRequestId,
) {
  const at = DateTime.formatIso(DateTime.makeUnsafe(atMs));
  const since = DateTime.formatIso(DateTime.makeUnsafe(atMs - DAY_MS));
  const subject = pullRequest === undefined ? null : subjectKeyOf(pullRequest);
  const recent = yield* sql<{ readonly run_id: string; readonly owners: string | null }>`
    SELECT run_id, MAX(CASE WHEN role = 'user' AND json_extract(payload_json, '$.createdBy') = 'user'
      THEN created_at END) AS owners
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${botThreadId} AND run_id IS NOT NULL
      AND created_at < ${at} AND created_at > ${since}
    GROUP BY run_id ORDER BY MAX(created_at) DESC LIMIT 12
  `;
  const lastOwnerMs = Math.max(
    0,
    ...recent.flatMap(({ owners }) => (owners === null ? [] : [Date.parse(owners)])),
  );
  let last: { readonly text: string; readonly at: number } | undefined;
  for (const { run_id } of recent) {
    const runId = RunId.make(run_id);
    const replies = yield* nukoLoadRunHumanReplies(threads, botThreadId, runId);
    const { turnItems } = yield* threads.getThreadRecords(botThreadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: ["dynamic_tool"],
      turnItemStatuses: ["completed"],
    });
    const sent = turnItems.flatMap((item) => {
      if (item.type !== "dynamic_tool") return [];
      const text = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
      return text === undefined
        ? []
        : [{ text, at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt) }];
    });
    for (const one of [...replies, ...sent])
      if (one.at < atMs && one.at > lastOwnerMs && one.at > (last?.at ?? 0)) last = one;
  }
  if (last !== undefined && asksForAnswer(last.text))
    return [{ text: last.text, isSubject: false }];
  const open = yield* sql<{ readonly question: string; readonly source_key: string | null }>`
    SELECT question, source_key FROM nuko_bot_questions
    WHERE bot_thread_id = ${botThreadId} AND draft_json IS NULL
      AND status IN ('open', 'answered', 'closed') AND created_at < ${at}
      AND (answered_at IS NULL OR answered_at > ${at})
  `.pipe(Effect.orElseSucceed(() => []));
  return open.map(({ question, source_key }): AskedText => ({
    text: question,
    isSubject: subject !== null && source_key === subject,
  }));
});

const messageIn = (json: string) => JSON.parse(json) as Omit<Message, "createdAt">;

const ownerMessagesSince = Effect.fn("NukoPullRequestYes.ownerMessages")(function* (
  sql: SqlClient.SqlClient,
  bots: ReadonlyArray<ThreadId>,
  sinceMs: number,
) {
  const rows = yield* sql<{ readonly payload_json: string; readonly created_at: string }>`
    SELECT payload_json, created_at FROM orchestration_v2_projection_messages
    WHERE ${sql.in("thread_id", bots)} AND role = 'user'
      AND created_at > ${DateTime.formatIso(DateTime.makeUnsafe(sinceMs))}
      AND json_extract(payload_json, '$.createdBy') = 'user'
  `;
  return rows
    .map(({ payload_json, created_at }) => ({
      message: messageIn(payload_json),
      atMs: Date.parse(created_at),
    }))
    .filter(({ message }) => nukoIsOwnerMessage(message as Message));
});

const MAX_SHOWN = 300;
const oneLine = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= MAX_SHOWN ? line : `${line.slice(0, MAX_SHOWN - 1)}…`;
};

export const latestDecisionOn = Effect.fn("NukoPullRequestYes.latestDecision")(function* <
  E,
>(input: {
  readonly sql: SqlClient.SqlClient;
  readonly threads: ContinuationRecordsReader<E>;
  readonly botThreadId: ThreadId;
  readonly bots: ReadonlyArray<ThreadId>;
  readonly chatOf: (botThreadId: ThreadId) => Effect.Effect<string | undefined>;
  readonly pullRequest: PullRequestId;
}) {
  const { sql, threads, botThreadId, pullRequest } = input;
  const nowMs = yield* Clock.currentTimeMillis;
  const elsewhere = [...(yield* repositoriesWith(sql, pullRequest.number))].some(
    (repository) => repository !== pullRequest.repository,
  );
  const bareCounts = (bots: ReadonlyArray<string>, verdict: PullRequestDecision["verdict"]) =>
    verdict === "no"
      ? !elsewhere || bots.includes(botThreadId)
      : !elsewhere && bots.includes(botThreadId);

  interface Event {
    readonly atMs: number;
    readonly bots: ReadonlyArray<string>;
    readonly shown: Effect.Effect<ShownHold>;
    readonly read: Effect.Effect<PullRequestDecision | "hold" | undefined, E | SqlError.SqlError>;
  }
  const shownOf = Effect.fnUntraced(function* (
    atMs: number,
    bot: string | undefined,
    words: NonNullable<ShownHold["words"]>,
    held: Effect.Effect<boolean, SqlError.SqlError>,
  ): Effect.fn.Return<ShownHold> {
    if (yield* held.pipe(Effect.orElseSucceed(() => true))) return { atMs, private: true };
    const chat = bot === undefined ? undefined : yield* input.chatOf(ThreadId.make(bot));
    return { atMs, ...(chat === undefined ? {} : { chat }), words };
  });
  const cards = (yield* readCards(sql, pullRequest, subjectKeyOf(pullRequest))).map(
    (card): Event => {
      const picked = pickedOf(card);
      const said = [...picked.map(({ label }) => label), typedOf(card)]
        .filter((part) => part !== "")
        .join(" ");
      const shown = shownOf(
        card.answeredAtMs,
        card.bots[0],
        { card: oneLine(card.question), said: oneLine(said) },
        answersHeldCard(sql, nukoQuestionAnswerMessageId(card.questionId, 0)),
      );
      const read = Effect.gen(function* () {
        const read = decisionOnCard(card, pullRequest);
        if (read === undefined || (read.bare && !bareCounts(card.bots, read.verdict)))
          return undefined;
        return {
          verdict: read.verdict,
          atMs: card.answeredAtMs,
          ...(read.bare ? { bareSinceMs: card.createdAtMs } : {}),
          coversLater: read.coversLater,
          effects: effectsNamedIn(
            [card.question, ...picked.flatMap(({ label, detail }) => [label, detail ?? ""])].join(
              "\n",
            ),
            OWNER_ONLY_EFFECTS,
            pullRequest,
          ),
          allowedBaseBranches: read.allowedBaseBranches,
          shown: yield* shown,
        } satisfies PullRequestDecision;
      });
      return { atMs: card.answeredAtMs, bots: card.bots, shown, read };
    },
  );
  const typed = (yield* ownerMessagesSince(sql, input.bots, nowMs - TYPED_DAYS * DAY_MS)).map(
    ({ message, atMs }): Event => {
      const text = message.text ?? "";
      const shown = shownOf(
        atMs,
        message.threadId,
        { said: oneLine(ownWords(text)) },
        isPrivateTurn(sql, message.threadId, [message as Message]),
      );
      const read = Effect.gen(function* () {
        const first = readTypedAnswer(text, [], pullRequest);
        if (nukoIsQuestionAnswerMessage(message.id)) return first === "hold" ? first : undefined;
        if (first === "stop") {
          const answered = yield* askedBefore(sql, threads, message.threadId, atMs, pullRequest);
          const aboutSomethingElse =
            answered.length > 0 && !answered.some((asked) => asksAbout(asked, pullRequest));
          return aboutSomethingElse ? undefined : "hold";
        }
        const before =
          first === undefined &&
          isClearYes(text) &&
          (yield* askedAboutIt(sql, message.threadId, atMs, pullRequest))
            ? yield* askedBefore(sql, threads, message.threadId, atMs, pullRequest)
            : [];
        const read = first ?? readTypedAnswer(text, before, pullRequest);
        if (read === undefined || read === "hold") return read;
        if (read === "stop") return undefined;
        if (read.bare && !bareCounts([message.threadId], read.verdict)) return undefined;
        return {
          verdict: read.verdict,
          atMs,
          ...(read.bare ? { bareSinceMs: atMs } : {}),
          coversLater: read.coversLater,
          effects: effectsNamedIn(
            [...before.map((asked) => asked.text), ownWords(text)].join("\n"),
            OWNER_ONLY_EFFECTS,
            pullRequest,
          ),
          allowedBaseBranches: evaluateSingleOwnerMessage(ownWords(text)).allowedBaseBranches,
          shown: yield* shown,
        } satisfies PullRequestDecision;
      });
      return { atMs, bots: [message.threadId], shown, read };
    },
  );

  const holds: Array<Event> = [];
  let yes: PullRequestDecision | undefined;
  for (const event of [...cards, ...typed].toSorted((left, right) => right.atMs - left.atMs)) {
    if (yes !== undefined && event.atMs !== yes.atMs) return yes;
    const read = yield* event.read;
    if (read === undefined) continue;
    if (read === "hold") {
      holds.push(event);
      continue;
    }
    if (read.verdict === "no") return read;
    const stopped = holds.find(
      ({ bots: [bot] }) => bot === botThreadId || event.bots.includes(bot!),
    );
    if (stopped !== undefined)
      return { ...read, verdict: "no" as const, atMs: stopped.atMs, shown: yield* stopped.shown };
    yes ??= read;
  }
  return yes;
});
