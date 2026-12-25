import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoCardOfMessage } from "../botChat/answerMessage.ts";
import {
  asksInWordsWhereNoBotDecides,
  isClaimForgotten,
  readEveryActiveControlRule,
} from "../memory/controlRules.ts";
import { continuesRunOf, ownerMessageIsDecided } from "../memory/offTheRecord/decided.ts";
import { theTurnThatAnswered } from "../memory/offTheRecord/turnRuns.ts";
import { isKeptPrivate } from "../memory/privateText.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import type { HiddenBy } from "./types.ts";

export const LOOKBACK_MS = 14 * 86_400_000;
const LINKED_LATE_MS = 3_600_000;
const REPEATED_WORDS = 6;
const SHORTEST_REPEAT = 4;
const UNFINISHED = new Set(["queued", "preparing", "starting", "running", "waiting"]);

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

export interface SaidMessage {
  readonly id: string;
  readonly text: string;
  readonly at: number;
  readonly byOwner: boolean;
  readonly fromAgent: boolean;
  readonly turnEnd?: number | undefined;
  readonly keptOut?: boolean | undefined;
}

export const readMessage = (payload: string, decided = 1): SaidMessage | null => {
  const message = Option.getOrNull(decodeMessage(payload));
  if (message === null) return null;
  const { id, text, createdAt, createdBy, scheduledTaskId } = message;
  return {
    id,
    text,
    at: DateTime.toEpochMillis(createdAt),
    byOwner: nukoIsOwnerMessage(message),
    keptOut: decided !== 1,
    fromAgent:
      scheduledTaskId === undefined &&
      (createdBy === "agent" ||
        message.senderThreadId !== undefined ||
        message.linkedSender !== undefined),
  };
};

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const runsOfWords = (words: ReadonlyArray<string>, length: number) =>
  Array.from({ length: Math.max(0, words.length - length + 1) }, (_, index) =>
    words.slice(index, index + length).join(" "),
  );

type Repeats = ReadonlyMap<number, ReadonlySet<string>>;

const repeatsOf = (secrets: ReadonlyArray<string>): Repeats => {
  const repeats = new Map<number, Set<string>>();
  for (const words of secrets.map(wordsOf)) {
    if (words.length < SHORTEST_REPEAT) continue;
    const length = Math.min(REPEATED_WORDS, words.length);
    const known = repeats.get(length) ?? new Set<string>();
    for (const run of runsOfWords(words, length)) known.add(run);
    repeats.set(length, known);
  }
  return repeats;
};

const isRepeated = (all: ReadonlyArray<Repeats>, text: string) => {
  const words = wordsOf(text);
  return all.some((repeats) =>
    [...repeats].some(([length, known]) =>
      runsOfWords(words, length).some((run) => known.has(run)),
    ),
  );
};

const readPrivate = Effect.fn("DayReview.readPrivate")(function* (
  sql: SqlClient.SqlClient,
  windowStart: string,
) {
  const since = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(windowStart) - LOOKBACK_MS));
  const rules = yield* readEveryActiveControlRule(sql);
  const withheld = new Set(
    rules.flatMap(({ excludedMessageIds }) =>
      excludedMessageIds.map((id) => nukoCardOfMessage(id) ?? id),
    ),
  );
  const isWithheld = ({ id }: SaidMessage) => withheld.has(nukoCardOfMessage(id) ?? id);
  const isPrivate = (said: SaidMessage) =>
    said.byOwner && (said.keptOut === true || isKeptPrivate(said.text) || isWithheld(said));

  const messages = yield* sql<{
    readonly thread_id: string;
    readonly run_id: string | null;
    readonly payload_json: string;
    readonly decided: number;
    readonly status: string | null;
    readonly completed_at: string | null;
    readonly answering_from: string | null;
    readonly answering_to: string | null;
  }>`
    SELECT m.thread_id, m.run_id, m.payload_json, ${ownerMessageIsDecided(sql, "m")} AS decided,
      turn.status, turn.completed_at,
      answering.requested_at AS answering_from, answering.completed_at AS answering_to
    FROM orchestration_v2_projection_messages m
    LEFT JOIN orchestration_v2_projection_runs turn ON turn.run_id = m.run_id
    LEFT JOIN orchestration_v2_projection_runs answering
      ON ${theTurnThatAnswered(sql, "turn", "m")}
    WHERE m.role = 'user' AND m.created_at > ${since}
      AND json_extract(m.payload_json, '$.createdBy') = 'user'
  `;
  const continues = sql.literal(continuesRunOf("payload_json"));
  const continuations = yield* sql<{
    readonly run_id: string;
    readonly status: string | null;
    readonly completed_at: string | null;
    readonly continues: string;
  }>`
    SELECT run_id, status, completed_at, ${continues} AS continues
    FROM orchestration_v2_projection_runs
    WHERE json_valid(payload_json) AND ${continues} IS NOT NULL
  `;
  const ends = new Map(
    [...messages, ...continuations].map(({ run_id, status, completed_at }) => [
      run_id,
      UNFINISHED.has(status ?? "") ? Infinity : Date.parse(completed_at ?? "") || 0,
    ]),
  );
  const continuedBy = Map.groupBy<string | null, (typeof continuations)[number]>(
    continuations,
    ({ continues }) => continues,
  );
  const endOf = (runId: string | null, seen = new Set<string | null>()): number =>
    runId === null || seen.has(runId)
      ? 0
      : Math.max(
          ends.get(runId) ?? 0,
          ...(continuedBy.get(runId) ?? []).map(({ run_id }) => endOf(run_id, seen.add(runId))),
        );
  const secrets: Array<string> = [];
  const turns: Array<{ readonly from: number; readonly to: number }> = [];
  const read = messages.map(({ payload_json, decided, ...message }) => ({
    ...message,
    said: readMessage(payload_json, decided),
  }));
  const asking = read.filter(
    ({ said }) => said !== null && said.byOwner && asksInWordsWhereNoBotDecides(said.text),
  );
  const withoutABot = new Set(
    asking.length === 0
      ? []
      : (yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE ${sql.in("thread_id", [...new Set(asking.map(({ thread_id }) => thread_id))])}
            AND json_extract(payload_json, '$.botConfig') IS NULL
        `).map(({ thread_id }) => thread_id),
  );
  const asksThere = new Set(asking.filter(({ thread_id }) => withoutABot.has(thread_id)));
  for (const one of read) {
    const { run_id, said, answering_from, answering_to } = one;
    if (said === null || !(isPrivate(said) || asksThere.has(one))) continue;
    secrets.push(said.text);
    turns.push({ from: said.at, to: Math.max(said.at, endOf(run_id)) });
    if (answering_from !== null && answering_to !== null)
      turns.push({ from: Date.parse(answering_from), to: Date.parse(answering_to) });
  }
  return {
    rules,
    isWithheld,
    isPrivate,
    inPrivateTurn: (at: number, lateMs = 0) =>
      turns.some(({ from, to }) => from <= at && at <= to + lateMs),
    repeats: [repeatsOf(secrets)],
    chatsReadSince: -Infinity,
  };
});

interface ReviewedThread {
  readonly createdAt: number;
  readonly said: ReadonlyArray<SaidMessage | null> | null;
  readonly texts: ReadonlyArray<string>;
}

export interface PrivateThreads {
  readonly hiddenBy: (thread: ReviewedThread) => HiddenBy | null;
  readonly onLinkedMachine: (
    said: ReadonlyArray<SaidMessage>,
    chatsReadSince?: number,
  ) => PrivateThreads;
}

const judge = (known: Effect.Success<ReturnType<typeof readPrivate>>): PrivateThreads => ({
  hiddenBy: ({ createdAt, said, texts }) => {
    const read = said?.filter((one) => one !== null) ?? [];
    if (said === null || read.length < said.length) return "unread";
    const saysItPrivately = ({ byOwner, keptOut, text }: SaidMessage) =>
      byOwner && (keptOut === true || isKeptPrivate(text) || asksInWordsWhereNoBotDecides(text));
    if (read.some(saysItPrivately)) return "own_words";
    const received = read.filter(({ fromAgent }) => fromAgent).map(({ at }) => at);
    if (received.some((at) => at < known.chatsReadSince)) return "unread";
    if ([createdAt, ...received].some((at) => known.inPrivateTurn(at))) return "private_time";
    const all = [...texts, ...read.map(({ text }) => text)];
    if (read.some(known.isWithheld) || all.some((text) => isClaimForgotten(known.rules, text)))
      return "forgotten";
    return all.some((text) => isRepeated(known.repeats, text)) ? "repeated" : null;
  },
  onLinkedMachine: (said, chatsReadSince = -Infinity) => {
    const secrets = said.filter(known.isPrivate);
    return judge({
      ...known,
      inPrivateTurn: (at) =>
        known.inPrivateTurn(at, LINKED_LATE_MS) ||
        secrets.some(
          ({ at: from, turnEnd }) =>
            turnEnd !== undefined && from <= at && at <= turnEnd + LINKED_LATE_MS,
        ),
      repeats: [...known.repeats, repeatsOf(secrets.map(({ text }) => text))],
      chatsReadSince,
    });
  },
});

const unreadable: PrivateThreads = { hiddenBy: () => "unread", onLinkedMachine: () => unreadable };

export const makePrivateThreads = (sql: SqlClient.SqlClient, windowStart: string) =>
  readPrivate(sql, windowStart).pipe(
    Effect.map(judge),
    Effect.catchCause((cause) =>
      Effect.logWarning("The nightly review could not read what is private.", { cause }).pipe(
        Effect.as(unreadable),
      ),
    ),
  );

export const countHidden = (threads: ReadonlyArray<{ readonly hiddenBy?: HiddenBy | null }>) => {
  const hidden: Partial<Record<HiddenBy, number>> = {};
  for (const { hiddenBy } of threads)
    if (hiddenBy != null) hidden[hiddenBy] = (hidden[hiddenBy] ?? 0) + 1;
  return hidden;
};
