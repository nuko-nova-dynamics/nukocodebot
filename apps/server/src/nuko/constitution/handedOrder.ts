import type { OrchestrationV2ConversationMessage, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoAttestedTurn } from "../botTurnNote.ts";
import { nukoIsQuestionAnswerMessage } from "../botChat/answerMessage.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoTakesBack } from "../takesBack.ts";
import { ownerMessageWithholdsMerge, splitCardAnswer } from "./lineage.ts";

export interface HandedJob {
  readonly text: string;
  readonly includeOwnerMessage?: boolean | undefined;
}

type Message = OrchestrationV2ConversationMessage;
type CallerRun = { readonly id: RunId; readonly enteredAt: number };

const QUOTE_WINDOW_MS = 12 * 60 * 60_000;
const QUOTE_SCAN_LIMIT = 512;
const MIN_QUOTED_WORDS = 4;
const MAX_MESSAGES = 8;
const QUOTED = /"([^"\n]+)"|«([^»\n]+)»/gu;
const CITATION = /\[[^\]\n]*\]\(t3-citation:[^)\s]*\)/gu;
const PICK = /^[A-F](?:\s*,\s*[A-F])*(?:\r?\n|$)/u;

const onlyWords = (text: string) =>
  ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

const isLongEnough = (words: string) =>
  words.split(" ").filter((word) => word.length > 1).length >= MIN_QUOTED_WORDS;

interface Quote {
  readonly words: string;
  readonly line: string;
}

const quotesIn = (text: string): ReadonlyArray<Quote> =>
  text
    .replace(/[“”]/gu, '"')
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .flatMap((line) =>
      [...line.matchAll(QUOTED)].map((match) => ({
        words: onlyWords(match[1] ?? match[2] ?? ""),
        line: onlyWords(line),
      })),
    )
    .filter(({ words }) => isLongEnough(words));

const typedWords = (message: Message) => {
  const text = message.text.replace(CITATION, " ");
  return onlyWords(
    nukoIsQuestionAnswerMessage(message.id)
      ? splitCardAnswer(text).replyText.replace(PICK, "")
      : text,
  );
};

const sentAt = (message: Message) => DateTime.toEpochMillis(message.createdAt);

export const ownerMessagesQuotedIn = (
  text: string,
  messages: ReadonlyArray<Message>,
  before: number,
): ReadonlyArray<Message> => {
  const reports = messages
    .filter((message) => !nukoIsOwnerMessage(message))
    .map((message) => onlyWords(message.text));
  const quotes = quotesIn(text).filter(
    ({ line }) => !reports.some((report) => report.includes(line)),
  );
  return messages.filter(
    (message) =>
      nukoIsOwnerMessage(message) &&
      sentAt(message) < before &&
      sentAt(message) >= before - QUOTE_WINDOW_MS &&
      (ownerMessageWithholdsMerge(message.text) || !nukoTakesBack(message)) &&
      quotes.some(({ words }) => typedWords(message).includes(words)),
  );
};

/** The owner's own messages a Bot handed a job over with, as this server recorded them. */
export const nukoOrderHandedOver = Effect.fn("NukoConstitution.orderHandedOver")(function* (
  threads: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords"
  >,
  botThreadId: ThreadId,
  run: CallerRun,
  { text, includeOwnerMessage }: HandedJob,
) {
  const oldestFirst = (messages: ReadonlyArray<Message>) =>
    messages.toSorted((left, right) => sentAt(left) - sentAt(right)).slice(-MAX_MESSAGES);
  if (includeOwnerMessage === true) {
    const turn = yield* nukoAttestedTurn(threads, botThreadId, run);
    const joined = [...(turn?.approvingSteers ?? []), ...(turn?.cardAnswers ?? [])];
    if (joined.length > 0)
      return oldestFirst(
        joined.filter(({ id }, at) => joined.findIndex((one) => one.id === id) === at),
      );
  }
  if (quotesIn(text).length === 0) return [];
  const { messages } = yield* threads.getThreadRecords(botThreadId, ["messages"], {
    messageRoles: ["user"],
    recentMessageLimit: QUOTE_SCAN_LIMIT,
  });
  return oldestFirst(ownerMessagesQuotedIn(text, messages, run.enteredAt));
});
