import type { MessageId, ThreadId } from "@t3tools/contracts";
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

export const OWNER_MEANINGS = ["holds", "allows", "otherJob", "nothing"] as const;

export interface OwnerAnswer {
  readonly messageId: string;
  readonly means: (typeof OWNER_MEANINGS)[number];
  readonly job?: string | undefined;
}

export interface OwnerMessage {
  readonly id: MessageId;
  readonly threadId: ThreadId;
  readonly turnRunIds: ReadonlyArray<string>;
  readonly sentAtMs: number;
  readonly tappedAtMs: number | undefined;
  readonly isCardAnswer: boolean;
  readonly text: string;
  readonly chat?: string | undefined;
  readonly isPrivate: boolean;
}

export interface OwnerMessagesOfJob {
  readonly messages: ReadonlyArray<OwnerMessage>;
  readonly isOtherJob: (job: string) => boolean;
  readonly isJobKnown: boolean;
  readonly orderedIn: ReadonlyArray<OwnerMessage>;
}

export const isRefusalOf = (
  hold: LineageHold,
  { threadId, turnRunIds, sentAtMs, text }: OwnerMessage,
): boolean =>
  threadId === hold.originBotThreadId &&
  (turnRunIds.includes(hold.originRunId) || sentAtMs === hold.grantedAtMs) &&
  ownerMessageWithholdsMerge(text);

export interface OwnerDecision {
  readonly unanswered: ReadonlyArray<OwnerMessage>;
  readonly holds: ReadonlyArray<OwnerMessage>;
  readonly allows?: OwnerMessage;
  readonly elsewhere: ReadonlyArray<OwnerMessage>;
}

export const decideByOwnerAnswers = (
  { messages, isOtherJob }: OwnerMessagesOfJob,
  answers: ReadonlyArray<OwnerAnswer>,
): OwnerDecision => {
  const answerTo = new Map(answers.map((answer) => [answer.messageId, answer]));
  const known = new Set<string>(messages.map(({ id }) => id));
  const unanswered = answers.every(({ messageId }) => known.has(messageId))
    ? messages.filter(({ id }) => !answerTo.has(id))
    : messages;
  if (unanswered.length > 0) return { unanswered, holds: [], elsewhere: [] };

  const readings = messages
    .map((message) => {
      const { means, job } = answerTo.get(message.id)!;
      const { sentAtMs, tappedAtMs, text } = message;
      const refuses = ownerMessageWithholdsMerge(text);
      const isKnownElsewhere = means === "otherJob" && job !== undefined && isOtherJob(job);
      const isElsewhere = isKnownElsewhere || (means === "otherJob" && !refuses);
      const latestMs = Math.max(sentAtMs, tappedAtMs ?? sentAtMs);
      if (means === "allows" && tappedAtMs !== undefined && ownerMessageMayAllowMerge(text))
        return { message, isKnownElsewhere, counts: "allows" as const, atMs: tappedAtMs };
      const counts = isElsewhere
        ? ("elsewhere" as const)
        : means === "holds" || refuses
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
  for (const { message, isKnownElsewhere, counts } of readings) {
    if (allows?.isCardAnswer === true && !isKnownElsewhere && nukoTakesBack(message)) {
      holds = heldBeforeTheYes;
      allows = undefined;
    }
    if (counts === "holds") {
      holds.push(message);
      allows = undefined;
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
  return { unanswered: [], holds, elsewhere, ...(allows === undefined ? {} : { allows }) };
};

export const showOwnerMessage = ({
  sentAtMs,
  tappedAtMs: atMs = sentAtMs,
  chat,
  isPrivate,
  text,
}: OwnerMessage): ShownHold =>
  isPrivate
    ? { atMs, private: true }
    : {
        atMs,
        ...(chat === undefined ? {} : { chat }),
        words: evaluateSingleOwnerMessage(text.trim()).hold ?? { said: quoteHold(text) },
      };

export interface ListedOwnerMessage {
  readonly messageId: string;
  readonly at: string;
  readonly chat?: string;
  readonly private?: boolean;
  readonly text?: string;
}

const LISTED_CHARS = 40_000;

export const listForBot = (
  messages: ReadonlyArray<OwnerMessage>,
): ReadonlyArray<ListedOwnerMessage> => {
  let room = LISTED_CHARS;
  const fitting = messages.filter(({ text }, index) => (room -= text.length) >= 0 || index === 0);
  return fitting.map(({ id, sentAtMs, tappedAtMs = sentAtMs, chat, isPrivate, text }) => ({
    messageId: id,
    at: DateTime.formatIso(DateTime.makeUnsafe(tappedAtMs)),
    ...(chat === undefined ? {} : { chat }),
    ...(isPrivate ? { private: true } : { text }),
  }));
};
