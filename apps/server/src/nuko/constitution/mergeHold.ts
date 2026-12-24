import { type OrchestrationV2ConversationMessage, RunId, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCardOfMessage } from "../botChat/answerMessage.ts";
import {
  isMessageSuppressedByControlRules,
  readActiveControlRules,
} from "../memory/controlRules.ts";
import { isPrivateText } from "../memory/privateText.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { evaluateSingleOwnerMessage, type LineageHold, type OwnerHoldWords } from "./lineage.ts";

type Threads = Pick<
  ThreadManagementService.ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords"
>;

export interface ShownHold {
  readonly atMs: number;
  readonly private?: true;
  readonly chat?: string;
  readonly sentence?: string;
  readonly card?: string;
  readonly unclear?: true;
}

export interface StandingHold {
  readonly grantedAtMs: number;
  readonly hold?: ShownHold;
}

export interface HeldWork {
  readonly id: string;
  readonly title: string;
  readonly pullRequestTitle?: string | undefined;
  readonly pullRequestUrls: ReadonlyArray<string>;
  readonly startedAtMs: number;
  readonly reassigned: boolean;
  readonly holds: () => ReadonlyArray<LineageHold>;
}

interface HoldMessage extends OwnerHoldWords {
  readonly text: string;
  readonly atMs: number;
}

const MAX_SENTENCE_CHARS = 300;
const RECENT_OWNER_MESSAGES = 64;
const COVERS_ALL_WORK_RE =
  /\b(?:any\w*|all|both|every\w*|each|nothing|none|neither|them|these|those|else|others?|another|rest)\b/iu;
const HELPER_TITLE_RE = /\b(?:reviews?|tests?|checks?|audits?|verif\w*|research)\b/iu;
const GENERIC_WORDS = new Set(
  "the and for with from into that this your you our its new add fix fixe make build update change version work worker task job review test code page screen app site bug issue pull request merge show first wait before until ready not don can will please want need see let have has are was shall should could would continue keep going start finish about".split(
    " ",
  ),
);

const wordsOf = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .map((word) => word.replace(/(?<=\p{L}{3})s$/u, ""))
      .filter((word) => word.length >= 3 && !GENERIC_WORDS.has(word)),
  );

const mentionsPullRequest = (text: string, urls: ReadonlyArray<string>): boolean =>
  urls.some((url) => {
    const number = /\/pull\/(\d+)/u.exec(url)?.[1];
    return (
      number !== undefined &&
      new RegExp(String.raw`(?:#|\bpr\s*#?|/pull/)${number}(?!\d)`, "iu").test(text)
    );
  });

const mayMean = (message: HoldMessage, work: HeldWork): boolean => {
  if (mentionsPullRequest(message.text, work.pullRequestUrls)) return true;
  const said = wordsOf(message.text);
  return [...wordsOf(`${work.title} ${work.pullRequestTitle ?? ""}`)].some((word) =>
    said.has(word),
  );
};

const clearlyNames = (message: HoldMessage, work: HeldWork): boolean => {
  if (mentionsPullRequest(message.names, work.pullRequestUrls)) return true;
  const launchedForIt = !work.reassigned && work.startedAtMs >= message.atMs;
  const named = wordsOf(message.names);
  const title = [...wordsOf(work.title)];
  const shared = title.filter((word) => named.has(word)).length;
  if ((launchedForIt || work.reassigned) && !message.asksToSeeFirst)
    return shared >= 2 && shared === title.length && !HELPER_TITLE_RE.test(work.title);
  return shared >= 2 || (shared === 1 && (launchedForIt || title.length === 1));
};

const isHeldBy = (work: HeldWork, hold: LineageHold, message: HoldMessage): boolean =>
  work
    .holds()
    .some(
      (own) =>
        own.originBotThreadId === hold.originBotThreadId &&
        own.originRunId === hold.originRunId &&
        own.grantedAtMs >= message.atMs,
    );

const readHoldTurn = Effect.fn("NukoMergeHold.readTurn")(function* (
  threads: Threads,
  hold: LineageHold,
) {
  const originRunId = RunId.make(hold.originRunId);
  const read = yield* threads.getThreadRecords(hold.originBotThreadId, ["runs", "messages"], {
    runIds: [originRunId],
    messageRunIds: [originRunId],
    messageRoles: ["user"],
  });
  const run = read.runs.find(({ id }) => id === originRunId);
  const wholeTurn =
    run !== undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined;
  if (wholeTurn) return { wholeTurn, messages: read.messages };
  const recent = yield* threads.getThreadRecords(hold.originBotThreadId, ["messages"], {
    messageRoles: ["user"],
    recentMessageLimit: RECENT_OWNER_MESSAGES,
  });
  const last = recent.messages.find(
    (message) =>
      nukoIsOwnerMessage(message) && DateTime.toEpochMillis(message.createdAt) === hold.grantedAtMs,
  );
  return {
    wholeTurn,
    messages: recent.messages.filter(({ runId }) => runId !== null && runId === last?.runId),
  };
});

const holdMessagesOf = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlyArray<HoldMessage> => {
  let holding: Array<HoldMessage> = [];
  for (const { text, createdAt } of messages) {
    const read = evaluateSingleOwnerMessage(text.trim());
    const atMs = DateTime.toEpochMillis(createdAt);
    if (read.mergeWithheld)
      holding.push(...read.holds.map((words) => ({ ...words, text, atMs })).toReversed());
    else if (read.explicitLift) holding = [];
  }
  return holding.toReversed();
};

const isPrivateTurn = Effect.fn("NukoMergeHold.isPrivateTurn")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) {
    const rules = yield* readActiveControlRules(sql, botThreadId);
    const withheld = new Set(
      rules.flatMap(({ excludedMessageIds }) =>
        excludedMessageIds.map((id) => nukoCardOfMessage(id) ?? id),
      ),
    );
    return messages.some(
      ({ id, text }) =>
        isPrivateText(text) ||
        withheld.has(nukoCardOfMessage(id) ?? id) ||
        isMessageSuppressedByControlRules(rules, id, text),
    );
  },
  Effect.catchCause(() => Effect.succeed(true)),
);

const clipSentence = (sentence: string): string => {
  const line = sentence.replace(/\s+/gu, " ");
  return line.length <= MAX_SENTENCE_CHARS ? line : `${line.slice(0, MAX_SENTENCE_CHARS - 1)}…`;
};

const standingInTurn = Effect.fn("NukoMergeHold.standingInTurn")(function* (
  input: {
    readonly threads: Threads;
    readonly sql: SqlClient.SqlClient;
    readonly works: ReadonlyArray<HeldWork>;
    readonly work: HeldWork | undefined;
    readonly approvedAtMs: number | undefined;
  },
  hold: LineageHold,
): Effect.fn.Return<StandingHold | null> {
  const approved = (atMs: number) => input.approvedAtMs !== undefined && input.approvedAtMs > atMs;
  if (approved(hold.grantedAtMs)) return null;
  const unread: StandingHold = { grantedAtMs: hold.grantedAtMs };
  const turn = yield* readHoldTurn(input.threads, hold).pipe(
    Effect.catchCause(() => Effect.undefined),
  );
  if (turn === undefined) return unread;
  const said = turn.messages
    .filter(
      (message) =>
        nukoIsOwnerMessage(message) &&
        DateTime.toEpochMillis(message.createdAt) <= hold.grantedAtMs,
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    );
  const messages = holdMessagesOf(said);
  if (messages.length === 0) return unread;
  const { work } = input;
  const others = input.works.filter((other) => other.id !== work?.id);
  const meansOtherWork = (message: HoldMessage) =>
    turn.wholeTurn &&
    work !== undefined &&
    !work.reassigned &&
    work.startedAtMs < message.atMs &&
    !COVERS_ALL_WORK_RE.test(message.sentence) &&
    wordsOf(work.title).size > 0 &&
    !mayMean(message, work) &&
    others.some((other) => clearlyNames(message, other) && isHeldBy(other, hold, message));
  const answersOtherCard = ({ card, ...message }: HoldMessage) =>
    turn.wholeTurn &&
    work !== undefined &&
    card?.saysNothingOfMerging === true &&
    wordsOf(card.question).size > 0 &&
    wordsOf(work.title).size > 0 &&
    !mayMean(message, work);
  const standing = messages.find(
    (message) =>
      !(turn.wholeTurn && approved(message.atMs)) &&
      !meansOtherWork(message) &&
      !answersOtherCard(message),
  );
  if (standing === undefined) return null;
  const { atMs } = standing;
  if (yield* isPrivateTurn(input.sql, hold.originBotThreadId, said))
    return { ...unread, hold: { atMs, private: true } };
  const shell = yield* input.threads
    .getThreadShell(hold.originBotThreadId)
    .pipe(Effect.orElseSucceed(() => null));
  const unclear =
    work !== undefined &&
    !COVERS_ALL_WORK_RE.test(standing.sentence) &&
    !mayMean(standing, work) &&
    (!isHeldBy(work, hold, standing) || others.some((other) => isHeldBy(other, hold, standing)));
  return {
    ...unread,
    hold: {
      atMs,
      sentence: clipSentence(standing.card?.answer ?? standing.sentence),
      ...(standing.card === undefined ? {} : { card: clipSentence(standing.card.question) }),
      ...(shell === null ? {} : { chat: shell.title }),
      ...(unclear ? { unclear: true as const } : {}),
    },
  };
});

export const findStandingHold = Effect.fn("NukoMergeHold.findStanding")(function* (
  input: Parameters<typeof standingInTurn>[0] & { readonly holds: ReadonlyArray<LineageHold> },
): Effect.fn.Return<StandingHold | null> {
  for (const hold of input.holds.toSorted((left, right) => right.grantedAtMs - left.grantedAtMs)) {
    const standing = yield* standingInTurn(input, hold);
    if (standing !== null) return standing;
  }
  return null;
});
