import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsQuestionAnswerMessage } from "../botChat/answerMessage.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { splitCardAnswer } from "./lineage.ts";
import { activeConstitutionStore } from "./store.ts";

export interface HandedJob {
  readonly text: string;
  readonly includeOwnerMessage?: boolean | undefined;
}

type Message = OrchestrationV2ConversationMessage;

const REPORT_SCAN_LIMIT = 512;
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

const WORDS_BEFORE_A_QUOTE = 1;

const isLongEnough = (quoted: string) => {
  const words = quoted.trim().split(" ");
  return words.length >= MIN_QUOTED_WORDS && words.filter((word) => word.length > 1).length > 1;
};

interface Quote {
  readonly words: string;
  readonly inPlace: string;
}

const quotesIn = (text: string): ReadonlyArray<Quote> =>
  text
    .replace(/[“”]/gu, '"')
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .flatMap((line) =>
      [...line.matchAll(QUOTED)].map((match) => {
        const words = onlyWords(match[1] ?? match[2] ?? "");
        const before = onlyWords(line.slice(0, match.index)).trim().split(" ");
        return {
          words,
          inPlace: onlyWords(`${before.slice(-WORDS_BEFORE_A_QUOTE).join(" ")}${words}`),
        };
      }),
    )
    .filter(({ words }) => isLongEnough(words));

export const mayHoldAnOrder = ({ text, includeOwnerMessage }: HandedJob) =>
  includeOwnerMessage === true || quotesIn(text).length > 0;

export interface OwnerText {
  readonly id: MessageId;
  readonly text: string;
  readonly sentAtMs: number;
}

const typedWords = ({ id, text: written }: Pick<OwnerText, "id" | "text">) => {
  const text = written.replace(CITATION, " ");
  return onlyWords(
    nukoIsQuestionAnswerMessage(id) ? splitCardAnswer(text).replyText.replace(PICK, "") : text,
  );
};

const sentAt = (message: Message) => DateTime.toEpochMillis(message.createdAt);

export const ownerTextsQuotedIn = (
  text: string,
  owners: ReadonlyArray<OwnerText>,
): ReadonlyArray<OwnerText & Pick<Quote, "inPlace">> => {
  const newestFirst = owners
    .map((owner) => ({ owner, words: typedWords(owner) }))
    .toSorted((left, right) => right.owner.sentAtMs - left.owner.sentAtMs);
  return quotesIn(text).flatMap(({ words: quoted, inPlace }) => {
    const newest = newestFirst.find(({ words }) => words.includes(quoted));
    return newest === undefined ? [] : [{ ...newest.owner, inPlace }];
  });
};

export const isForwarded = (inPlace: string, reports: ReadonlyArray<string>) =>
  reports.some((report) => onlyWords(report).includes(inPlace));

export const ownerWordsHandedOver = Effect.fn("NukoConstitution.ownerWordsHandedOver")(function* (
  threads: Pick<ThreadManagementService.ThreadManagementServiceShape, "getThreadRecords">,
  botThreadId: ThreadId,
  turn: {
    readonly byOwner: boolean;
    readonly approvingSteers: ReadonlyArray<Message>;
    readonly cardAnswers: ReadonlyArray<Message>;
  },
  enteredAt: number,
  { text, includeOwnerMessage }: HandedJob,
) {
  if (turn.byOwner || !mayHoldAnOrder({ text, includeOwnerMessage })) return [];
  const store = activeConstitutionStore();
  const quotedWords = Effect.fnUntraced(function* () {
    if (quotesIn(text).length === 0) return [];
    const quoted = ownerTextsQuotedIn(text, yield* store.ownerTexts(botThreadId, enteredAt));
    if (quoted.length === 0) return [];
    const { messages: recent } = yield* threads.getThreadRecords(botThreadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: REPORT_SCAN_LIMIT,
    });
    const reports = recent
      .filter((message) => !nukoIsOwnerMessage(message))
      .map((message) => message.text);
    const messageIds = quoted
      .filter(({ inPlace }) => !isForwarded(inPlace, reports))
      .map(({ id }) => id);
    if (messageIds.length === 0) return [];
    const { messages } = yield* threads.getThreadRecords(botThreadId, ["messages"], { messageIds });
    return messages.filter((message) => messageIds.includes(message.id));
  });
  const joined =
    includeOwnerMessage === true
      ? [...new Set([...turn.approvingSteers, ...turn.cardAnswers])]
      : [];
  const words = [
    ...new Map(
      [...joined, ...(yield* quotedWords())]
        .filter(nukoIsOwnerMessage)
        .map((message) => [message.id, message] as const),
    ).values(),
  ];
  if (words.length === 0) return [];
  const isPrivate = yield* store.privateMessages(botThreadId);
  return words
    .filter((message) => !isPrivate(message))
    .toSorted((left, right) => sentAt(left) - sentAt(right))
    .slice(-MAX_MESSAGES);
});
