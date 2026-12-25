import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  NukoBotDraft,
  NukoBotQuestionAnswer,
  NukoBotQuestionOption,
} from "@t3tools/contracts/nuko/botChat";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import { ownerWords, renderOwnerText } from "../owner.ts";

/** A worker's pending question that a Bot's card relays to the owner. */
export interface NukoAskSource {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

/** What the card keeps of the worker's question, so his answer can be sent to it. */
export interface NukoAskSourceQuestion {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly value?: string }>;
  readonly multiSelect?: boolean;
  readonly allowCustomAnswer?: boolean;
}

/** The source as the card stores it. */
export interface NukoStoredAskSource extends NukoAskSource {
  readonly title: string | null;
  readonly questions: ReadonlyArray<NukoAskSourceQuestion>;
}

/**
 * The card another Bot asks the owner on about the same subject, which a `shared` row follows: on
 * this machine when `environmentId` is absent.
 */
export interface NukoSharedCard {
  readonly environmentId?: EnvironmentId;
  /** The linked machine's label, for the Bot that hears his answer. */
  readonly machine?: string;
  readonly questionId: string;
  /** The title of the Bot whose card it is. */
  readonly owner: string;
}

/** A card about a subject, as a linked machine reports it. */
export interface NukoCardClosing {
  readonly by: "owner" | "bot";
  readonly reason?: string;
}

export interface NukoSubjectCard {
  readonly questionId: string;
  readonly owner: string;
  readonly createdAt: string;
  readonly status: "open" | "answered" | "closed";
  readonly question: string;
  readonly options: ReadonlyArray<NukoBotQuestionOption>;
  readonly multiSelect: boolean;
  readonly answer?: NukoBotQuestionAnswer;
  readonly answerSource?: "web" | "mobile";
  /** Chief-of-staff Bot that answered the card; absent when the owner answered. */
  readonly answeredBy?: { readonly botThreadId: ThreadId; readonly name: string };
  readonly closing?: NukoCardClosing;
  /** Closed in favor of this card, as its own machine names it. */
  readonly movedTo?: NukoSharedCard;
  /** When the owner answered it or it closed. */
  readonly answeredAt?: string;
}

/** A linked machine's card about a subject, found by `findSubject` or offered by it. */
export interface NukoSubjectCardThere {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly card: NukoSubjectCard;
}

export interface NukoSubjectOffer {
  readonly botThreadId: ThreadId;
  readonly subjectKey: string;
  readonly card: NukoSubjectCard;
}

/**
 * How long a card the owner answered keeps its subject: another Bot asking about the same email or
 * issue within this time gets his answer, not a new card.
 */
export const NUKO_SUBJECT_ANSWER_HOLD_MS = 24 * 60 * 60_000;

const SUBJECT_MAX_CHARS = 500;

/**
 * One key per outside subject, however a Bot writes its id: a URL without scheme, `www.`, query,
 * fragment or trailing slash, in lower case; a GitHub issue or PR as `github.com/owner/repo#N`,
 * from its URL (any tab of it) or `owner/repo#N`; and a mail Message-ID without its angle
 * brackets. Null for an empty id.
 */
export const nukoSubjectKey = (subject: string): string | null => {
  let id = subject.trim().slice(0, SUBJECT_MAX_CHARS);
  // Issues and PRs share one number space, and an issue URL with a PR's number opens the PR.
  // GitHub owners have no dots, so `example.com/page#2` is not one.
  const github =
    /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([a-z0-9-]+\/[\w.-]+)(?:\/(?:pull|issues)\/|#)(\d+)(?:[/?#].*)?$/iu.exec(
      id,
    );
  if (github !== null) return `subject:github.com/${github[1]!.toLowerCase()}#${github[2]}`;
  const url = /^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^?#\s]*)/iu.exec(id);
  if (url !== null) id = url[1]!.replace(/\/+$/u, "").toLowerCase();
  else id = id.replace(/^<(.+)>$/u, "$1").trim();
  return id === "" ? null : `subject:${id}`;
};

/** The subject a key names, as a Bot gave it. */
export const nukoSubjectOfKey = (key: string) =>
  key.slice("subject:".length).replace(/#(?:draft|next)-[0-9a-f]{16}$/u, "");

const fnv1a = (text: string) => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
};

export const nukoNextQuestionKey = (subjectKey: string, question: string) =>
  `${subjectKey}#next-${fnv1a(question.trim())}`;

/**
 * The key of a card that asks to send a draft about a subject. Bots asking to send the same draft
 * share one card; the owner's answer about the mail itself, or about another draft of it, does not
 * hold it. FNV-1a over the draft, so every machine makes the same key.
 */
export const nukoDraftSubjectKey = (subjectKey: string, draft: NukoBotDraft): string => {
  const text = JSON.stringify([
    draft.kind,
    draft.to,
    draft.subject ?? null,
    draft.body,
    // Absent for drafts the Bot sends, so their keys stay what they were.
    ...(draft.mail === undefined ? [] : [draft.mail]),
    ...(draft.from === undefined ? [] : [{ from: draft.from }]),
  ]);
  return `${subjectKey}#draft-${fnv1a(text)}`;
};

/**
 * Which of two cards about one subject stands when Bots on two machines asked at the same moment:
 * an answered card, else the older one, else the lower id. Both machines decide the same way.
 */
export const nukoSubjectCardFirst = (
  a: { readonly status: string; readonly createdAt: string; readonly order: string },
  b: { readonly status: string; readonly createdAt: string; readonly order: string },
): boolean => {
  if ((a.status === "answered") !== (b.status === "answered")) return a.status === "answered";
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt;
  return a.order < b.order;
};

export type NukoAskSourceRead =
  | {
      readonly kind: "pending";
      readonly title: string | null;
      readonly questions: ReadonlyArray<NukoAskSourceQuestion>;
    }
  /** Answered (`answered`), or dismissed, expired or gone. */
  | { readonly kind: "settled"; readonly answered: boolean };

/** Why an answer did not reach the worker. `unreachable` may work on a later try. */
export type NukoAskSourceFailure = "settled" | "refused" | "unreachable";

/**
 * Reads and answers a worker's pending question, on this machine or a linked one. The card code
 * cannot depend on peer forwarding, which is built after it, so the linked-worker layer sets the
 * port when it starts, as it does for `NukoLinkedBotReplyHolder`.
 */
export interface NukoAskSourcePort {
  /** This server's environment. */
  readonly environmentId?: EnvironmentId;
  /** Fails only when the machine could not be asked; a gone thread or request reads as settled. */
  readonly read: (
    botThreadId: ThreadId,
    source: NukoAskSource,
    /** Also read the worker thread's title, an extra call to another machine. */
    withTitle?: boolean,
  ) => Effect.Effect<NukoAskSourceRead, "unreachable">;
  readonly respond: (
    botThreadId: ThreadId,
    source: NukoAskSource,
    answers: ProviderUserInputAnswers,
    sender?: { readonly botThreadId: ThreadId; readonly name: string },
  ) => Effect.Effect<void, NukoAskSourceFailure>;
  readonly launcherOf?: (
    botThreadId: ThreadId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Effect.Effect<ThreadId | undefined>;
  /**
   * Each linked machine's card about a subject (open, or answered within the hold), and the
   * machines that did not answer. Never fails: a machine it cannot reach is listed as such.
   */
  readonly findSubject?: (
    botThreadId: ThreadId,
    subjectKey: string,
    only?: ReadonlyArray<EnvironmentId>,
  ) => Effect.Effect<{
    readonly cards: ReadonlyArray<NukoSubjectCardThere>;
    readonly reached: ReadonlyArray<EnvironmentId>;
  }>;
  /** A linked machine's card about a subject; null when it is gone or about no subject. */
  readonly readSubjectCard?: (
    botThreadId: ThreadId,
    environmentId: EnvironmentId,
    questionId: string,
  ) => Effect.Effect<NukoSubjectCard | null, "unreachable">;
  /**
   * Tells every linked machine of this Bot's card about a subject, so its Bots can follow the
   * card even with no link back here. A machine whose own card for the subject comes first
   * (`nukoSubjectCardFirst`) answers with it: this card should give way to it.
   */
  readonly offerSubject?: (
    botThreadId: ThreadId,
    subjectKey: string,
    card: NukoSubjectCard,
  ) => Effect.Effect<ReadonlyArray<NukoSubjectCardThere>>;
  readonly offerSubjects?: (
    offers: ReadonlyArray<NukoSubjectOffer>,
    onStanding?: (
      questionId: string,
      standing: ReadonlyArray<NukoSubjectCardThere>,
    ) => Effect.Effect<void>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<NukoSubjectCardThere>>>;
}

/**
 * The card a card that gave way names, as the follower's machine sees it: `movedTo` without an
 * environment is on the followed card's own machine, and one on `here` is local.
 */
export const nukoSharedSeenFrom = (
  movedTo: NukoSharedCard,
  followed: NukoSharedCard,
  here: EnvironmentId | undefined,
): NukoSharedCard => {
  const environmentId = movedTo.environmentId ?? followed.environmentId;
  if (environmentId === undefined || environmentId === here) {
    return { questionId: movedTo.questionId, owner: movedTo.owner };
  }
  const machine = movedTo.environmentId === undefined ? followed.machine : movedTo.machine;
  return {
    environmentId,
    ...(machine === undefined ? {} : { machine }),
    questionId: movedTo.questionId,
    owner: movedTo.owner,
  };
};

export const NukoAskSourceHolder = Context.Reference<{ port?: NukoAskSourcePort }>(
  "t3/nuko/NukoAskSource",
  { defaultValue: () => ({}) },
);

/** One open card per worker question on this server. */
export const nukoAskSourceKey = (source: NukoAskSource) =>
  JSON.stringify([source.environmentId, source.threadId, source.requestId]);

/**
 * the owner's answer on the card in the worker's own terms, or why it cannot be: a picked option goes
 * as the worker's option with the same label, and typed words as the worker's own answer text.
 */
export const nukoAnswersForSource = (
  questions: ReadonlyArray<NukoAskSourceQuestion>,
  cardOptions: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
): { readonly answers: ProviderUserInputAnswers } | { readonly reason: string } => {
  const [question] = questions;
  if (question === undefined) {
    return { reason: `${ownerWords().Name} answers that prompt only on the worker's own card` };
  }
  if (questions.length !== 1) {
    return { reason: "the worker asked several questions at once" };
  }
  if (!("option" in answer) && !("options" in answer)) {
    return question.allowCustomAnswer === false
      ? { reason: "the worker's question takes only its own options" }
      : { answers: { [question.id]: answer.text.trim() } };
  }
  if ("options" in answer && answer.text !== undefined && answer.text.trim() !== "") {
    return { reason: renderOwnerText("{{Owner}} added words to {{their}} picks") };
  }
  const picked = "option" in answer ? [answer.option] : answer.options;
  const values: string[] = [];
  for (const index of picked) {
    const label = cardOptions[index]?.label.trim().toLowerCase();
    const match = question.options.find((option) => option.label.trim().toLowerCase() === label);
    if (label === undefined || match === undefined) {
      return { reason: "the card's options are not the worker's options" };
    }
    values.push(match.value ?? match.label);
  }
  if (question.multiSelect === true) return { answers: { [question.id]: values } };
  const [value] = values;
  if (value === undefined || values.length !== 1) {
    return { reason: "the worker's question takes one choice" };
  }
  return { answers: { [question.id]: value } };
};
