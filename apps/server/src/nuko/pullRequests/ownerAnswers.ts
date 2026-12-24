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
  readonly atMs: number;
  readonly sentAtMs: number;
  readonly isCardAnswer: boolean;
  readonly isTimeKnown: boolean;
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

  let holds: Array<OwnerMessage> = [];
  let heldBeforeTheYes: Array<OwnerMessage> = [];
  let allows: OwnerMessage | undefined;
  const elsewhere: Array<OwnerMessage> = [];
  for (const message of messages) {
    const { means, job } = answerTo.get(message.id)!;
    const refuses = ownerMessageWithholdsMerge(message.text);
    const isKnownElsewhere = means === "otherJob" && job !== undefined && isOtherJob(job);
    const isElsewhere = isKnownElsewhere || (means === "otherJob" && !refuses);
    const isAllowed =
      means === "allows" && message.isTimeKnown && ownerMessageMayAllowMerge(message.text);
    if (allows?.isCardAnswer === true && !isKnownElsewhere && nukoTakesBack(message)) {
      holds = heldBeforeTheYes;
      allows = undefined;
    }
    if (isElsewhere) elsewhere.push(message);
    else if (means === "holds" || (refuses && !isAllowed)) {
      holds.push(message);
      allows = undefined;
    } else if (isAllowed && holds.every(({ atMs }) => atMs < message.atMs)) {
      heldBeforeTheYes = [...(allows?.isCardAnswer === true ? heldBeforeTheYes : []), ...holds];
      holds = [];
      allows = message;
    }
  }
  return { unanswered: [], holds, elsewhere, ...(allows === undefined ? {} : { allows }) };
};

export const showOwnerMessage = ({ atMs, chat, isPrivate, text }: OwnerMessage): ShownHold =>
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
  return fitting.map(({ id, atMs, chat, isPrivate, text }) => ({
    messageId: id,
    at: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
    ...(chat === undefined ? {} : { chat }),
    ...(isPrivate ? { private: true } : { text }),
  }));
};
