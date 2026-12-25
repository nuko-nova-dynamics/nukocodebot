import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import {
  evaluateSingleOwnerMessage,
  type LineageHold,
  ownerMessageMayAllowMerge,
  ownerMessageWithholdsMerge,
  quoteHold,
} from "../constitution/lineage.ts";
import type { ShownHold } from "../constitution/mergeHold.ts";
import { nukoTakesBack } from "../takesBack.ts";
import {
  holdsByName,
  isForAnother,
  isNoToSomethingElse,
  leavesInDoubt,
  refusalIsAbout,
  refusalNames,
  yesNames,
} from "./namedPullRequests.ts";

export const OWNER_MEANINGS = [
  "holds",
  "allows",
  "orders",
  "otherJob",
  "unclear",
  "nothing",
] as const;

export interface OwnerAnswer {
  readonly messageId: string;
  readonly means: (typeof OWNER_MEANINGS)[number];
  readonly job?: string | undefined;
  readonly seemsAbout?: string | undefined;
}

export interface OwnerMessage {
  readonly id: MessageId;
  readonly answerId: string;
  readonly threadId: ThreadId;
  readonly turnRunIds: ReadonlyArray<string>;
  readonly sentAtMs: number;
  readonly tappedAtMs: number | undefined;
  readonly isCardAnswer: boolean;
  readonly subject?: string | undefined;
  readonly text: string;
  readonly chat?: string | undefined;
  readonly isPrivate: boolean;
  readonly isOnlyAsked?: boolean;
  readonly after?: string | undefined;
}

const EDITED_AT = /~\d+$/u;

export const answerIdOf = (id: string, sentAtMs: number, changedAtMs: number) =>
  changedAtMs === sentAtMs ? id : `${id}~${changedAtMs}`;

export const messageIdOf = (answerId: string) => answerId.replace(EDITED_AT, "");

export interface OwnerMessagesOfJob {
  readonly messages: ReadonlyArray<OwnerMessage>;
  readonly isOtherJob: (job: string) => boolean;
  readonly isJobKnown: boolean;
  readonly isEveryChatRead: boolean;
  readonly jobKey: string;
  readonly remembered: ReadonlyArray<OwnerAnswer>;
  readonly orderedIn: ReadonlyArray<OwnerMessage>;
}

export const isRefusalOf = (
  hold: LineageHold,
  { threadId, turnRunIds, sentAtMs, text, isOnlyAsked }: OwnerMessage,
): boolean =>
  isOnlyAsked !== true &&
  threadId === hold.originBotThreadId &&
  (turnRunIds.includes(hold.originRunId) || sentAtMs === hold.grantedAtMs) &&
  ownerMessageWithholdsMerge(text);

export interface OwnerDecision {
  readonly unanswered: ReadonlyArray<OwnerMessage>;
  readonly holds: ReadonlyArray<OwnerMessage>;
  readonly allows?: OwnerMessage;
  readonly elsewhere: ReadonlyArray<OwnerMessage>;
  readonly unclear: ReadonlyMap<OwnerMessage, string>;
  readonly yesForOthers: ReadonlyArray<OwnerMessage>;
  readonly ordersOthers: ReadonlyArray<OwnerMessage>;
}

const reachesOneOf = (urls: ReadonlyArray<string>, message: OwnerMessage) =>
  !message.isCardAnswer || urls.some((url) => yesNames(message, url));

export const decideByOwnerAnswers = (
  { messages, isOtherJob }: OwnerMessagesOfJob,
  answers: ReadonlyArray<OwnerAnswer>,
  pullRequestUrls: ReadonlyArray<string>,
): OwnerDecision => {
  const answerTo = new Map(answers.map((answer) => [answer.messageId, answer]));
  const unanswered = messages.filter(({ answerId }) => !answerTo.has(answerId));
  if (unanswered.length > 0)
    return {
      unanswered,
      holds: [],
      elsewhere: [],
      unclear: new Map(),
      yesForOthers: [],
      ordersOthers: [],
    };

  const readings = messages
    .map((message) => {
      const { means, job } = answerTo.get(message.answerId)!;
      const { sentAtMs, tappedAtMs, text } = message;
      const refuses = message.isOnlyAsked !== true && ownerMessageWithholdsMerge(text);
      const isNamed = pullRequestUrls.some((url) => refusalNames(message, url));
      const isSetAside =
        refuses &&
        (means === "nothing" || means === "otherJob") &&
        isNoToSomethingElse(message, pullRequestUrls);
      const isKnownElsewhere =
        isSetAside ||
        (means === "otherJob" &&
          !isNamed &&
          job !== undefined &&
          (isOtherJob(job) || refusalIsAbout(message, job)));
      const isElsewhere = isKnownElsewhere || (means === "otherJob" && !refuses);
      const latestMs = Math.max(sentAtMs, tappedAtMs ?? sentAtMs);
      const isHeldHere =
        (message.isOnlyAsked !== true &&
          pullRequestUrls.some((url) => holdsByName(message, url))) ||
        (means === "allows" &&
          message.isCardAnswer &&
          !reachesOneOf(pullRequestUrls, message) &&
          pullRequestUrls.some((url) => leavesInDoubt(message, url)));
      if (isHeldHere)
        return { message, isKnownElsewhere: false, counts: "holds" as const, atMs: latestMs };
      if (means === "allows" && tappedAtMs !== undefined && ownerMessageMayAllowMerge(text))
        return { message, isKnownElsewhere, counts: "allows" as const, atMs: tappedAtMs };
      const counts = isElsewhere
        ? ("elsewhere" as const)
        : means === "holds" || means === "unclear" || refuses
          ? ("holds" as const)
          : ("nothing" as const);
      return { message, isKnownElsewhere, counts, atMs: latestMs };
    })
    .toSorted(
      (left, right) =>
        left.atMs - right.atMs ||
        Number(right.counts === "allows") - Number(left.counts === "allows"),
    );

  let holds: Array<OwnerMessage> = [];
  let heldBeforeTheYes: Array<OwnerMessage> = [];
  let allows: OwnerMessage | undefined;
  const yesForOthers: Array<OwnerMessage> = [];
  for (const { message, isKnownElsewhere, counts } of readings) {
    if (allows?.isCardAnswer === true && !isKnownElsewhere && nukoTakesBack(message)) {
      holds = heldBeforeTheYes;
      allows = undefined;
    }
    if (counts === "holds") {
      holds.push(message);
      allows = undefined;
    }
    if (counts === "allows" && !reachesOneOf(pullRequestUrls, message)) {
      yesForOthers.push(message);
      continue;
    }
    if (counts === "allows") {
      heldBeforeTheYes = [...(allows?.isCardAnswer === true ? heldBeforeTheYes : []), ...holds];
      holds = [];
      allows = message;
    }
  }
  const elsewhere = readings.flatMap(({ message, counts }) =>
    counts === "elsewhere" ? [message] : [],
  );
  const unclear = new Map(
    holds.flatMap((message) => {
      const { means, seemsAbout = "unknown" } = answerTo.get(message.answerId)!;
      return means === "unclear" ? [[message, seemsAbout] as const] : [];
    }),
  );
  return {
    unanswered: [],
    holds,
    elsewhere,
    unclear,
    yesForOthers,
    ordersOthers: yesForOthers.filter((message) => isForAnother(message, pullRequestUrls)),
    ...(allows === undefined ? {} : { allows }),
  };
};

export const showOwnerMessage = (
  { sentAtMs, tappedAtMs: atMs = sentAtMs, chat, isPrivate, isCardAnswer, text }: OwnerMessage,
  part: "what holds" | "all of it" = "what holds",
): ShownHold =>
  isPrivate
    ? { atMs, private: true }
    : {
        atMs,
        ...(chat === undefined ? {} : { chat }),
        words: (part === "what holds" || isCardAnswer
          ? evaluateSingleOwnerMessage(text.trim()).hold
          : undefined) ?? { said: quoteHold(text) },
      };

export interface ListedOwnerMessage {
  readonly messageId: string;
  readonly at: string;
  readonly chat?: string;
  readonly private?: boolean;
  readonly text?: string;
  readonly after?: string;
}

const LISTED_CHARS = 40_000;
const AFTER_CHARS = 150;

const showAfter = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= 2 * AFTER_CHARS
    ? line
    : `${line.slice(0, AFTER_CHARS)}…${line.slice(-AFTER_CHARS)}`;
};

const forBot = ({
  answerId,
  sentAtMs,
  tappedAtMs = sentAtMs,
  chat,
  isPrivate,
  text,
  after,
}: OwnerMessage): ListedOwnerMessage => ({
  messageId: answerId,
  at: DateTime.formatIso(DateTime.makeUnsafe(tappedAtMs)),
  ...(chat === undefined ? {} : { chat }),
  ...(isPrivate
    ? { private: true }
    : { text, ...(after === undefined ? {} : { after: showAfter(after) }) }),
});

export const listForBot = (
  messages: ReadonlyArray<OwnerMessage>,
): ReadonlyArray<ListedOwnerMessage> => {
  let room = LISTED_CHARS;
  return messages
    .filter(({ text }, index) => (room -= text.length) >= 0 || index === 0)
    .map(forBot);
};

const ANSWERED_CHARS = 300;

export const listAnswers = (
  messages: ReadonlyArray<OwnerMessage>,
  answers: ReadonlyArray<OwnerAnswer>,
): ReadonlyArray<ListedOwnerMessage & OwnerAnswer> =>
  messages.flatMap((message) => {
    const answer = answers.find(({ messageId }) => messageId === message.answerId);
    const { text } = message;
    const short = text.length > ANSWERED_CHARS ? `${text.slice(0, ANSWERED_CHARS)}…` : text;
    return answer === undefined ? [] : [{ ...forBot({ ...message, text: short }), ...answer }];
  });
