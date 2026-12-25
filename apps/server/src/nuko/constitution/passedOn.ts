import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoAttestedTurn } from "../botTurnNote.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import {
  CITATION,
  type HandedJob,
  isLongEnough,
  onlyWords,
  type OwnerText,
} from "./handedOrder.ts";
import { nukoTakesBack } from "../takesBack.ts";
import { evaluateSingleOwnerMessage, ownerSaid } from "./lineage.ts";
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

const typedIn = ({ text }: Pick<OwnerText, "text">) =>
  ownerSaid(text.replace(CITATION, " ")).trim();

const openingOf = (typed: string) => onlyWords(typed.split(/[.,;:!?\n]/u)[0] ?? "");

export const endsOrLifts = (message: Pick<OwnerText, "text">) => {
  const own = { text: message.text.replace(CITATION, " ") };
  return nukoTakesBack(own) || evaluateSingleOwnerMessage(own.text.trim()).explicitLift;
};

export const ownerTextsPassedOn = (
  text: string,
  owners: ReadonlyArray<OwnerText>,
): ReadonlyArray<OwnerText> => {
  const marked = markedIn(text);
  if (marked.length === 0) return [];
  const whole = onlyWords(text);
  const newestFirst = owners
    .map((owner) => {
      const typed = typedIn(owner);
      return {
        owner,
        words: onlyWords(typed),
        opening: openingOf(typed),
        all: onlyWords(owner.text),
      };
    })
    .toSorted((left, right) => right.owner.sentAtMs - left.owner.sentAtMs);
  const unmarked = new Map<string, OwnerText>();
  for (const { owner, words } of newestFirst)
    if (isLongEnough(words) && !unmarked.has(words) && whole.includes(words))
      unmarked.set(words, owner);
  const byMark = marked.flatMap((quoted) => {
    const found = newestFirst.find(({ words, opening, all }) =>
      isLongEnough(quoted) ? all.includes(quoted) : words === quoted || opening === quoted,
    );
    return found === undefined ? [] : [found.owner];
  });
  return [...new Set([...unmarked.values(), ...byMark])];
};

export const ensurePassedOnTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_passed_on_words (
    bot_thread_id TEXT NOT NULL,
    worker_thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (bot_thread_id, worker_thread_id, message_id)
  )
`;

export const savePassedOn = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  messageIds: ReadonlyArray<MessageId>,
) => {
  const rows = messageIds.map((messageId): Record<string, unknown> => ({
    bot_thread_id: botThreadId,
    worker_thread_id: workerThreadId,
    message_id: messageId,
  }));
  return Arr.isReadonlyArrayNonEmpty(rows)
    ? sql`INSERT OR IGNORE INTO nuko_passed_on_words ${sql.insert(rows)}`.pipe(Effect.asVoid)
    : Effect.void;
};

export const readPassedOn = (
  sql: SqlClient.SqlClient,
  botThreadIds: ReadonlyArray<string>,
  workerThreadIds: ReadonlyArray<string>,
) =>
  botThreadIds.length === 0 || workerThreadIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly message_id: string }>`
        SELECT message_id FROM nuko_passed_on_words
        WHERE ${sql.in("bot_thread_id", botThreadIds)}
          AND ${sql.in("worker_thread_id", workerThreadIds)}
      `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));

export const notePassedOn = Effect.fn("NukoConstitution.notePassedOn")(function* (
  threads:
    | Pick<
        ThreadManagementService.ThreadManagementServiceShape,
        "getThreadShell" | "getThreadRecords"
      >
    | undefined,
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
    isPassing && run !== null && threads !== undefined
      ? yield* nukoAttestedTurn(threads, botThreadId, run)
      : undefined;
  const newest = owners.toSorted((left, right) => right.sentAtMs - left.sentAtMs)[0];
  const messageIds = new Set([
    ...ownerTextsPassedOn(text, owners).map(({ id }) => id),
    ...(isPassing && newest !== undefined ? [newest.id] : []),
    ...[...(turn?.messages ?? []), ...(turn?.steers ?? [])]
      .filter(nukoIsOwnerMessage)
      .map(({ id }) => id),
  ]);
  yield* store.savePassedOn(botThreadId, workerThreadId, [...messageIds]);
});
