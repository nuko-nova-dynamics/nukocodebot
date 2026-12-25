import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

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

const ownerTextsPassedOn = (
  text: string,
  owners: ReadonlyArray<OwnerText>,
): ReadonlyArray<OwnerText> => {
  const { long, short } = partsOf(text);
  const whole = onlyWords(text);
  const sent = owners.map((owner) => {
    const typed = typedIn(owner);
    return {
      owner,
      words: onlyWords(typed),
      opening: openingOf(typed),
      all: onlyWords(owner.text),
    };
  });
  return sent
    .filter(
      ({ words, opening, all }) =>
        (isLongEnough(words) && whole.includes(words)) ||
        long.some((quoted) => all.includes(quoted)) ||
        short.some((quoted) => words === quoted || opening === quoted),
    )
    .map(({ owner }) => owner);
};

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
  const store = activeConstitutionStore();
  if (!isPassing && onlyWords(text).trim() === "")
    return yield* store.savePassedOn(botThreadId, workerThreadId, []);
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
