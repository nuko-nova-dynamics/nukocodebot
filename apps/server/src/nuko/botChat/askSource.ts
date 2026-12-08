import type {
  EnvironmentId,
  NukoBotQuestionAnswer,
  NukoBotQuestionOption,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** A worker's pending question that a Bot's card relays to Julio. */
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
  ) => Effect.Effect<void, NukoAskSourceFailure>;
}

export const NukoAskSourceHolder = Context.Reference<{ port?: NukoAskSourcePort }>(
  "t3/nuko/NukoAskSource",
  { defaultValue: () => ({}) },
);

/** One open card per worker question on this server. */
export const nukoAskSourceKey = (source: NukoAskSource) =>
  JSON.stringify([source.environmentId, source.threadId, source.requestId]);

/**
 * Julio's answer on the card in the worker's own terms, or why it cannot be: a picked option goes
 * as the worker's option with the same label, and typed words as the worker's own answer text.
 */
export const nukoAnswersForSource = (
  questions: ReadonlyArray<NukoAskSourceQuestion>,
  cardOptions: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
): { readonly answers: ProviderUserInputAnswers } | { readonly reason: string } => {
  const [question] = questions;
  if (question === undefined) {
    return { reason: "Julio answers that prompt only on the worker's own card" };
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
    return { reason: "Julio added words to his picks" };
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
