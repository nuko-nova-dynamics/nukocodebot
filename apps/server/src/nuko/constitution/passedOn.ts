import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoAttestedTurn } from "../botTurnNote.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { type HandedJob, isLongEnough, onlyWords, type OwnerText, typedWords } from "./handedOrder.ts";
import { activeConstitutionStore } from "./store.ts";

const MARKED = [
  /"([^"\n]+)"/gu,
  /«([^»\n]+)»/gu,
  /`([^`\n]+)`/gu,
  /(?<=^|[\s(])['‘]([^\n]+?)['’](?=$|[\s.,;:!?)])/gmu,
  /^\s*>+\s?(.+)$/gmu,
];
const CUT = /…|\.{3,}|\[\.*\]/u;

const markedIn = (text: string): ReadonlyArray<string> => {
  const plain = text.replace(/[“”„]/gu, '"');
  return MARKED.flatMap((mark) => [...plain.matchAll(mark)])
    .flatMap((match) => (match[1] ?? "").split(CUT))
    .map(onlyWords)
    .filter((words) => words.trim() !== "");
};

export const ownerTextsPassedOn = (
  text: string,
  owners: ReadonlyArray<OwnerText>,
): ReadonlyArray<OwnerText> => {
  const marked = markedIn(text);
  if (marked.length === 0) return [];
  const whole = onlyWords(text);
  const newestFirst = owners
    .map((owner) => ({ owner, words: typedWords(owner), all: onlyWords(owner.text) }))
    .toSorted((left, right) => right.owner.sentAtMs - left.owner.sentAtMs);
  const newest = new Map<string, OwnerText>();
  for (const { owner, words } of newestFirst)
    if (isLongEnough(words) && !newest.has(words) && whole.includes(words))
      newest.set(words, owner);
  const byMark = marked.flatMap((quoted) => {
    const found = newestFirst.find(
      ({ words, all }) => words === quoted || (isLongEnough(quoted) && all.includes(quoted)),
    );
    return found === undefined ? [] : [found.owner];
  });
  return [...new Set([...newest.values(), ...byMark])];
};

export const ensurePassedOnTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_passed_on_words (
    bot_thread_id TEXT NOT NULL,
    worker_thread_id TEXT NOT NULL,
    since_ms INTEGER NOT NULL,
    PRIMARY KEY (bot_thread_id, worker_thread_id)
  )
`;

export const savePassedOn = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  sinceMs: number,
) => sql`
  INSERT INTO nuko_passed_on_words (bot_thread_id, worker_thread_id, since_ms)
  VALUES (${botThreadId}, ${workerThreadId}, ${sinceMs})
  ON CONFLICT (bot_thread_id, worker_thread_id)
    DO UPDATE SET since_ms = MIN(since_ms, excluded.since_ms)
`;

export const readPassedOn = (
  sql: SqlClient.SqlClient,
  botThreadIds: ReadonlyArray<string>,
  workerThreadIds: ReadonlyArray<string>,
) =>
  botThreadIds.length === 0 || workerThreadIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly since_ms: number }>`
        SELECT since_ms FROM nuko_passed_on_words
        WHERE ${sql.in("bot_thread_id", botThreadIds)}
          AND ${sql.in("worker_thread_id", workerThreadIds)}
      `.pipe(Effect.map((rows) => rows.map((row) => row.since_ms)));

export const notePassedOn = Effect.fn("NukoConstitution.notePassedOn")(function* (
  threads: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords"
  >,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  run: { readonly id: RunId; readonly enteredAt: number } | null,
  { text, includeOwnerMessage }: HandedJob,
) {
  const isPassing = includeOwnerMessage === true;
  if (!isPassing && markedIn(text).length === 0) return;
  const store = activeConstitutionStore();
  const enteredAt = run?.enteredAt ?? (yield* Clock.currentTimeMillis);
  const owners = yield* store.ownerTexts(botThreadId, enteredAt);
  const turn =
    isPassing && run !== null ? yield* nukoAttestedTurn(threads, botThreadId, run) : undefined;
  const newestMs = owners.map(({ sentAtMs }) => sentAtMs).toSorted((a, b) => b - a)[0];
  const times = [
    ...ownerTextsPassedOn(text, owners).map(({ sentAtMs }) => sentAtMs),
    ...(isPassing && newestMs !== undefined ? [newestMs] : []),
    ...[...(turn?.messages ?? []), ...(turn?.steers ?? [])]
      .filter(nukoIsOwnerMessage)
      .map(({ createdAt }) => DateTime.toEpochMillis(createdAt)),
  ];
  if (times.length > 0) yield* store.savePassedOn(botThreadId, workerThreadId, Math.min(...times));
});
