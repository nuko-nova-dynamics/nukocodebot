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
  /"([^"]+)"/gu,
  /"([^"\n]+)"/gu,
  /«([^»]+)»/gu,
  /`([^`]+)`/gu,
  /`([^`\n]+)`/gu,
  /(?<=^|[\s(])['‘]([^\n]+?)['’](?=$|[\s.,;:!?)])/gmu,
];
const QUOTED_LINES = /(?:^[^\S\n]*>.*(?:\n|$))+/gmu;
const MAX_WRAPPED_LINES = 6;
const CUT = /…|\.{3,}|\[\.*\]/u;

const wordsOf = (parts: ReadonlyArray<string>) =>
  parts
    .flatMap((part) => part.split(CUT))
    .map(onlyWords)
    .filter((words) => words.trim() !== "");

const wrappedRunsOf = (lines: ReadonlyArray<string>) =>
  lines.flatMap((_, from) =>
    Array.from({ length: Math.min(MAX_WRAPPED_LINES, lines.length - from) }, (_line, more) =>
      lines.slice(from, from + more + 1).join("\n"),
    ),
  );

const partsOf = (text: string) => {
  const plain = text.replace(/[“”„]/gu, '"');
  const lines = [...plain.matchAll(QUOTED_LINES)].flatMap(([block]) => [
    block,
    ...wrappedRunsOf(block.trimEnd().split("\n")),
  ]);
  const marked = wordsOf([
    ...MARKED.flatMap((mark) => [...plain.matchAll(mark)]).map((match) => match[1] ?? ""),
    ...lines,
  ]);
  return {
    long: [...marked, ...wordsOf(plain.split(/["«»`]/u))].filter(isLongEnough),
    short: marked.filter((words) => !isLongEnough(words)),
  };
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
  const { long, short } = partsOf(text);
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
  const inFull = new Map<string, OwnerText>();
  for (const { owner, words } of newestFirst)
    if (isLongEnough(words) && !inFull.has(words) && whole.includes(words))
      inFull.set(words, owner);
  const newestWith = (holds: (one: (typeof newestFirst)[number]) => boolean) =>
    newestFirst.find(holds)?.owner ?? [];
  return [
    ...new Set([
      ...inFull.values(),
      ...long.flatMap((quoted) => newestWith(({ all }) => all.includes(quoted))),
      ...short.flatMap((quoted) =>
        newestWith(({ words, opening }) => words === quoted || opening === quoted),
      ),
    ]),
  ];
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

export const readPassedOn = (sql: SqlClient.SqlClient, workerThreadIds: ReadonlyArray<string>) =>
  workerThreadIds.length === 0
    ? Effect.succeed(new Map<string, ReadonlySet<string>>())
    : sql<{ readonly bot_thread_id: string; readonly message_id: string }>`
        SELECT bot_thread_id, message_id FROM nuko_passed_on_words
        WHERE ${sql.in("worker_thread_id", workerThreadIds)}
      `.pipe(
        Effect.map((rows) => {
          const byBot = new Map<string, Set<string>>();
          for (const { bot_thread_id: bot, message_id: id } of rows)
            byBot.set(bot, (byBot.get(bot) ?? new Set()).add(id));
          return byBot as ReadonlyMap<string, ReadonlySet<string>>;
        }),
      );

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
  if (!isPassing && onlyWords(text).trim() === "") return;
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
