import { OrchestrationV2ConversationMessageJson, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  isClaimForgotten,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "../memory/controlRules.ts";
import { isKeptPrivate } from "../memory/privateText.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import type { HiddenBy } from "./types.ts";

const LOOKBACK_MS = 14 * 86_400_000;
const REPEATED_WORDS = 6;
const SHORTEST_REPEAT = 4;

type Rules = Effect.Success<ReturnType<typeof loadActiveControlRulesReadOnly>>;

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface SaidMessage {
  readonly id: string;
  readonly text: string;
  readonly byOwner: boolean;
}

export const readMessage = (payload: string): SaidMessage | null =>
  Option.match(decodeMessage(payload), {
    onNone: () => null,
    onSome: (message) => ({
      id: message.id,
      text: message.text,
      byOwner: nukoIsOwnerMessage(message),
    }),
  });

interface Turn {
  readonly from: number;
  readonly to: number;
  readonly isPrivate: boolean;
}

interface Origin {
  readonly rules: Rules;
  readonly repeats: Repeats;
  readonly turns: ReadonlyArray<Turn>;
}

interface Parent {
  readonly launcher: string | null;
  readonly createdAt: number;
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const runsOfWords = (words: ReadonlyArray<string>, length: number) =>
  Array.from({ length: Math.max(0, words.length - length + 1) }, (_, index) =>
    words.slice(index, index + length).join(" "),
  );

export type Repeats = ReadonlyMap<number, ReadonlySet<string>>;

export const repeatsOf = (secrets: ReadonlyArray<string>): Repeats => {
  const repeats = new Map<number, Set<string>>();
  for (const secret of secrets) {
    const words = wordsOf(secret);
    if (words.length < SHORTEST_REPEAT) continue;
    const length = Math.min(REPEATED_WORDS, words.length);
    const known = repeats.get(length) ?? new Set<string>();
    for (const run of runsOfWords(words, length)) known.add(run);
    repeats.set(length, known);
  }
  return repeats;
};

export const isRepeated = (all: ReadonlyArray<Repeats>, texts: ReadonlyArray<string>) =>
  texts.some((text) => {
    const words = wordsOf(text);
    const lengths = new Set(all.flatMap((repeats) => [...repeats.keys()]));
    return [...lengths].some((length) =>
      runsOfWords(words, length).some((run) => all.some((one) => one.get(length)?.has(run))),
    );
  });

const isRuledOut = (rules: Rules, text: string, id?: string) =>
  (id !== undefined && rules.some(({ excludedMessageIds }) => excludedMessageIds.includes(id))) ||
  isClaimForgotten(rules, text) ||
  isMessageSuppressedByControlRules(
    rules.filter(({ mode }) => mode !== "forget"),
    undefined,
    text,
  );

const isPrivateSaid = (rules: Rules, said: SaidMessage) =>
  (said.byOwner && isKeptPrivate(said.text)) || isRuledOut(rules, said.text, said.id);

const readOrigin = Effect.fn("DayReview.readOrigin")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  since: string,
) {
  const rules = yield* loadActiveControlRulesReadOnly(sql, ThreadId.make(threadId));
  const rows = yield* sql<{ readonly run_id: string | null; readonly payload_json: string }>`
    SELECT run_id, payload_json FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND role = 'user' AND created_at > ${since}
  `;
  const runs = yield* sql<{
    readonly run_id: string;
    readonly requested_at: string;
    readonly completed_at: string | null;
  }>`
    SELECT run_id, requested_at, completed_at FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND (completed_at IS NULL OR completed_at > ${since})
  `;
  const secrets: Array<string> = [];
  const privateRuns = new Set<string | null>();
  for (const { run_id, payload_json } of rows) {
    const said = readMessage(payload_json);
    if (said !== null && !isPrivateSaid(rules, said)) continue;
    privateRuns.add(run_id);
    if (said?.byOwner === true) secrets.push(said.text);
  }
  return {
    rules,
    repeats: repeatsOf(secrets),
    turns: runs.map(({ run_id, requested_at, completed_at }) => ({
      from: Date.parse(requested_at),
      to: completed_at === null ? Infinity : Date.parse(completed_at),
      isPrivate: privateRuns.has(run_id),
    })),
  } satisfies Origin;
});

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const idIn = (value: unknown, key = "threadId") => {
  const id = record(value)[key];
  return typeof id === "string" ? id : null;
};

const readParent = Effect.fn("DayReview.readParent")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const [row] = yield* sql<{ readonly payload_json: string; readonly created_at: string }>`
    SELECT payload_json, created_at FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
  `;
  if (row === undefined) return null;
  const payload = record(Option.getOrNull(decodeJson(row.payload_json)));
  const [work] = yield* sql<{ readonly bot_thread_id: string }>`
    SELECT bot_thread_id FROM nuko_open_work WHERE thread_id = ${threadId} LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  return {
    launcher:
      idIn(payload.launchedFrom) ??
      idIn(payload.lineage, "parentThreadId") ??
      idIn(payload.linkOrigin, "nukoBotThreadId") ??
      work?.bot_thread_id ??
      idIn(payload, "groupedUnderThreadId"),
    createdAt: Date.parse(row.created_at),
  } satisfies Parent;
});

export interface Launched {
  readonly by: "nobody" | "unknown" | { readonly threadId: string };
  readonly createdAt: string;
}

export const makePrivateThreads = Effect.fn("DayReview.privateThreads")(function* (
  sql: SqlClient.SqlClient,
  windowStart: string,
) {
  const since = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(windowStart) - LOOKBACK_MS));
  const origins = new Map<string, Origin>();
  const parents = new Map<string, Parent | null>();
  const originOf = Effect.fnUntraced(function* (threadId: string) {
    const known = origins.get(threadId) ?? (yield* readOrigin(sql, threadId, since));
    origins.set(threadId, known);
    return known;
  });
  const parentOf = Effect.fnUntraced(function* (threadId: string) {
    const known = parents.get(threadId);
    if (known !== undefined) return known;
    const read = yield* readParent(sql, threadId);
    parents.set(threadId, read);
    return read;
  });
  const bots = (yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND json_extract(payload_json, '$.botConfig.enabled') = 1
  `).map(({ thread_id }) => thread_id);

  const chainOf = Effect.fnUntraced(function* (launched: Launched) {
    const chain: Array<{ readonly origin: Origin; readonly at: number; readonly sure: boolean }> =
      [];
    if (launched.by === "nobody") return chain;
    let at = Date.parse(launched.createdAt);
    let next = launched.by === "unknown" ? null : launched.by.threadId;
    const seen = new Set<string>();
    while (next !== null && !seen.has(next)) {
      seen.add(next);
      const parent: Parent | null = yield* parentOf(next);
      if (parent === null) break;
      chain.push({ origin: yield* originOf(next), at, sure: true });
      if (parent.launcher === null) return chain;
      at = parent.createdAt;
      next = parent.launcher;
    }
    for (const bot of bots) chain.push({ origin: yield* originOf(bot), at, sure: false });
    return chain;
  });

  const startedPrivately = ({ turns }: Origin, at: number, sure: boolean) => {
    const begun = turns.filter(({ from }) => from <= at);
    if (!sure) return begun.some(({ to, isPrivate }) => isPrivate && to >= at);
    return begun.toSorted((a, b) => b.from - a.from)[0]?.isPrivate === true;
  };

  const launchedHere = Effect.fn("DayReview.launchedHere")(function* (
    threadId: string,
    payload: Record<string, unknown>,
  ) {
    const parent = yield* parentOf(threadId);
    const createdAt = DateTime.formatIso(DateTime.makeUnsafe(parent?.createdAt ?? 0));
    if (parent !== null && parent.launcher !== null)
      return { by: { threadId: parent.launcher }, createdAt } satisfies Launched;
    const byAgent = payload.createdBy === "agent" || idIn(payload.delegatedFrom) !== null;
    return { by: byAgent ? "unknown" : "nobody", createdAt } satisfies Launched;
  });

  const hiddenBy = Effect.fn("DayReview.hiddenBy")(function* (thread: {
    readonly launched: Launched;
    readonly said: ReadonlyArray<SaidMessage | null> | null;
    readonly texts: ReadonlyArray<string>;
  }): Effect.fn.Return<HiddenBy | null, SqlError.SqlError> {
    if (thread.said === null || thread.said.includes(null)) return "unread";
    const said = thread.said.filter((one) => one !== null);
    const own = said.filter(({ byOwner, text }) => byOwner && isKeptPrivate(text));
    if (own.length > 0) return "own_words";
    const texts = [...thread.texts, ...said.map(({ text }) => text)];
    const chain = yield* chainOf(thread.launched);
    if (chain.some(({ origin, at, sure }) => startedPrivately(origin, at, sure)))
      return "private_launch";
    if (
      chain.some(
        ({ origin: { rules } }) =>
          said.some(({ id, text }) => isRuledOut(rules, text, id)) ||
          thread.texts.some((text) => isRuledOut(rules, text)),
      )
    )
      return "forgotten";
    return isRepeated(
      chain.map(({ origin }) => origin.repeats),
      texts,
    )
      ? "repeated"
      : null;
  });
  return { hiddenBy, launchedHere };
});
export type PrivateThreads = Effect.Success<ReturnType<typeof makePrivateThreads>>;

export const countHidden = (threads: ReadonlyArray<{ readonly hiddenBy?: HiddenBy | null }>) => {
  const hidden: Partial<Record<HiddenBy, number>> = {};
  for (const { hiddenBy } of threads)
    if (hiddenBy != null) hidden[hiddenBy] = (hidden[hiddenBy] ?? 0) + 1;
  return hidden;
};
