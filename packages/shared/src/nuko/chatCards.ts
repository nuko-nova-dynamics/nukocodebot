import type { NukoBotQuestion, NukoMemorySave } from "@t3tools/contracts";

const NUKO_MEMORY_ENGINE_NAMES = {
  hindsight: "Hindsight",
  honcho: "Honcho",
  graphiti: "Graphiti",
} as const;

/**
 * What a "Saved to memory" card says under its text after Undo, with the engine names filled in:
 * null while nothing was undone. `kept` lists each engine that still holds the save, and why.
 */
export type NukoMemoryOutcome =
  | { readonly kind: "removed" }
  | { readonly kind: "partly_removed"; readonly removed: string; readonly kept: string }
  | { readonly kind: "not_removed"; readonly kept: string };

/** The card's outcome line and its button: Undo, Try again after a failed Undo, or none. */
export function nukoMemorySaveView(save: NukoMemorySave | undefined): {
  readonly outcome: NukoMemoryOutcome | null;
  readonly button: "undo" | "retry" | null;
} {
  if (save === undefined) return { outcome: null, button: null };
  if (save.status === "removed") return { outcome: { kind: "removed" }, button: null };
  if (save.status === "saved" && save.kept.length === 0) return { outcome: null, button: "undo" };
  const kept = save.kept
    .map(({ engine, reason }) => `${NUKO_MEMORY_ENGINE_NAMES[engine]}: ${reason}`)
    .join(" ");
  return save.status === "partly_removed"
    ? {
        outcome: {
          kind: "partly_removed",
          removed: save.removed.map((engine) => NUKO_MEMORY_ENGINE_NAMES[engine]).join(", "),
          kept,
        },
        button: "retry",
      }
    : { outcome: { kind: "not_removed", kept }, button: "retry" };
}

/** Lines with keys that stay put when a line repeats: its text and how often it came before. */
export function nukoKeyedLines(side: string, lines: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const nth = (seen.get(line) ?? 0) + 1;
    seen.set(line, nth);
    return { key: `${side}:${nth}:${line}`, line };
  });
}

/**
 * Which card an empty composer will target. `card`: the one whose Something else Julio picked,
 * while it is open. `detached`: he chose to send a message instead, until a card that was not open
 * then arrives. Once text is in the composer, `NukoDraftAnswerBinding` owns the draft instead.
 */
export type NukoAnswerChoice =
  | { readonly kind: "card"; readonly questionId: string }
  | { readonly kind: "detached"; readonly openIds: ReadonlyArray<string> };

/**
 * Persisted card binding for a non-empty composer draft: either a specific `question` (keeping
 * its text in case live state has not loaded or rolled past it) or an ordinary `message`.
 */
export type NukoDraftAnswerBinding =
  | { readonly kind: "question"; readonly questionId: string; readonly question: string }
  | { readonly kind: "message" };

/**
 * Whether a composer draft's content can be sent as a text answer to a question card. Empty drafts
 * are eligible so the bar can preview which card typing will answer; non-empty drafts with slash
 * commands, over-long text, attachments, context, reply or an armed fresh session are not.
 */
export function nukoDraftCanAnswerByText(input: {
  readonly text: string;
  readonly hasAttachmentsOrContext: boolean;
  readonly freshContext: boolean;
  readonly maxChars: number;
}): boolean {
  if (input.hasAttachmentsOrContext || input.freshContext) return false;
  const trimmed = input.text.trim();
  if (trimmed === "") return true;
  return !trimmed.startsWith("/") && trimmed.length <= input.maxChars;
}

/**
 * Next persisted binding after a composer text change: clearing the text clears the binding;
 * starting a draft from empty locks `onStart`; later edits keep the existing binding intact.
 */
export function nukoNextDraftAnswerBinding(
  existingText: string,
  existingBinding: NukoDraftAnswerBinding | null | undefined,
  nextText: string,
  onStart: NukoDraftAnswerBinding | undefined,
): NukoDraftAnswerBinding | null {
  if (nextText.trim() === "") return null;
  if (existingText.trim() === "" && onStart !== undefined) return onStart;
  return existingBinding ?? null;
}

/**
 * Shared state for both the composer bar and Send: `answering` an open card, `answered` (holding a
 * draft whose card closed elsewhere until Julio picks `next` or a message), or `none`.
 */
export type NukoComposerAnswerState =
  | { readonly kind: "none" }
  | { readonly kind: "answering"; readonly questionId: string; readonly question: string }
  | {
      readonly kind: "answered";
      readonly questionId: string;
      readonly question: string;
      readonly next: { readonly questionId: string; readonly question: string } | null;
    };

export function nukoComposerAnswerState(input: {
  readonly questions: ReadonlyArray<NukoBotQuestion> | undefined;
  readonly choice: NukoAnswerChoice | undefined;
  readonly draftText: string;
  readonly binding: NukoDraftAnswerBinding | null | undefined;
  readonly canAnswerByText: boolean;
}): NukoComposerAnswerState {
  if (!input.canAnswerByText) return { kind: "none" };
  if (input.draftText.trim() === "") {
    const target = nukoAnswerTarget(input.questions, input.choice);
    return target === null
      ? { kind: "none" }
      : { kind: "answering", questionId: target.questionId, question: target.question };
  }
  const binding = input.binding;
  if (binding?.kind !== "question") return { kind: "none" };
  if (input.questions === undefined) {
    return {
      kind: "answering",
      questionId: binding.questionId,
      question: binding.question,
    };
  }
  const bound = input.questions.find((question) => question.questionId === binding.questionId);
  if (bound?.status === "open") {
    return { kind: "answering", questionId: bound.questionId, question: bound.question };
  }
  const nextOpen = nukoAnswerTarget(input.questions, undefined);
  return {
    kind: "answered",
    questionId: binding.questionId,
    question: bound?.question ?? binding.question,
    next:
      nextOpen === null ? null : { questionId: nextOpen.questionId, question: nextOpen.question },
  };
}

/** What a new draft locks to when Julio begins typing from an empty composer. */
export function nukoAnswerOnDraftStart(
  state: NukoComposerAnswerState | null,
): NukoDraftAnswerBinding {
  return state?.kind === "answering"
    ? { kind: "question", questionId: state.questionId, question: state.question }
    : { kind: "message" };
}

/** The cards open now, for a choice to remember. */
export const nukoOpenQuestionIds = (questions: ReadonlyArray<NukoBotQuestion> | undefined) =>
  (questions ?? []).flatMap((question) =>
    question.status === "open" ? [question.questionId] : [],
  );

/** The card typed words answer: the one Julio picked, else the newest open one; null for none. */
export function nukoAnswerTarget(
  questions: ReadonlyArray<NukoBotQuestion> | undefined,
  choice: NukoAnswerChoice | undefined,
): NukoBotQuestion | null {
  let open = (questions ?? []).filter((question) => question.status === "open");
  if (choice?.kind === "card") {
    const picked = open.find((question) => question.questionId === choice.questionId);
    if (picked !== undefined) return picked;
  }
  if (choice?.kind === "detached") {
    const before = new Set(choice.openIds);
    open = open.filter((question) => !before.has(question.questionId));
  }
  let newest: NukoBotQuestion | null = null;
  for (const question of open) {
    if (newest === null || question.createdAt > newest.createdAt) newest = question;
  }
  return newest;
}

/** An option's letter on a question card: A, B, C, D. */
export const nukoOptionLetter = (index: number) => String.fromCharCode(65 + index);

/**
 * How a question card shows: open with its options, or answered with the option Julio picked or
 * his own words, and whether the Bot has his answer: `waiting` (it has not read it yet),
 * `delivered`, or `failed` (it did not arrive; the card offers Send again). `unknown` while the
 * chat's state has not loaded or an older server sent none.
 */
export function nukoQuestionCardView(question: NukoBotQuestion | undefined):
  | { readonly status: "unknown" | "open" }
  | {
      readonly status: "answered";
      readonly option: number | null;
      readonly text: string | null;
      readonly delivery: "waiting" | "delivered" | "failed";
    } {
  if (question === undefined) return { status: "unknown" };
  if (question.status === "open") return { status: "open" };
  const answer = question.answer;
  return {
    status: "answered",
    option: answer !== null && "option" in answer ? answer.option : null,
    text: answer !== null && "text" in answer ? answer.text : null,
    delivery:
      question.delivery === "failed"
        ? "failed"
        : question.delivery === "pending" || question.delivery === "sent"
          ? "waiting"
          : "delivered",
  };
}

/**
 * The cards the chat cannot draw at the Bot's tool result, because the result was never saved:
 * clients show them above the composer while they still need Julio or wait for the Bot.
 */
export const nukoComposerQuestions = (questions: ReadonlyArray<NukoBotQuestion> | undefined) =>
  (questions ?? [])
    .filter(
      (question) =>
        question.unanchored && (question.status === "open" || question.delivery !== "delivered"),
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));

/** Starts the id of the message that carries Julio's answer to a question card. */
const NUKO_QUESTION_ANSWER_MESSAGE_PREFIX = "nuko-question-answer:";

/**
 * The message that carries a card's answer to its Bot. The id is fixed per card and attempt, so a
 * send repeated after a restart is the same command; Send again is the next attempt.
 */
export const nukoQuestionAnswerMessageId = (questionId: string, attempt: number) =>
  `${NUKO_QUESTION_ANSWER_MESSAGE_PREFIX}${questionId}${attempt === 0 ? "" : `:${attempt}`}`;

/** The card stores the answer; its message only carries it, so nothing may change the message. */
export const nukoIsQuestionAnswerMessage = (messageId: string) =>
  messageId.startsWith(NUKO_QUESTION_ANSWER_MESSAGE_PREFIX);
