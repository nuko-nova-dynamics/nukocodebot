import {
  type NukoBotQuestion,
  type NukoBotQuestionAnswer,
  type NukoMemorySave,
  nukoQuestionOptions,
} from "@t3tools/contracts";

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
 * Which card an empty composer will target: only the one whose "Something else" (or "Answer next")
 * The owner explicitly picked, while it is open. Once text is in the composer, `NukoDraftAnswerBinding`
 * owns the draft instead.
 */
export type NukoAnswerChoice = { readonly kind: "card"; readonly questionId: string };

/**
 * Persisted card binding for a non-empty composer draft: either a specific `question` (keeping
 * its text in case live state has not loaded or rolled past it) or an ordinary `message`.
 * `explicit: true` distinguishes bindings created after opt-in card targeting from legacy
 * auto-bound drafts persisted by older builds.
 */
export type NukoDraftAnswerBinding =
  | {
      readonly kind: "question";
      readonly questionId: string;
      readonly question: string;
      readonly explicit: true;
    }
  | { readonly kind: "message" };

/** Legacy persisted shape before opt-in targeting, which may lack `explicit: true`. */
export type NukoPersistedDraftAnswerBinding =
  | {
      readonly kind: "question";
      readonly questionId: string;
      readonly question: string;
      readonly explicit?: true | undefined;
    }
  | { readonly kind: "message" };

/**
 * Accepts only explicit question bindings or ordinary message bindings; drops legacy pre-opt-in
 * `question` bindings whose intent is unknown while leaving the draft's text intact.
 */
export function nukoNormalizeDraftAnswerBinding(
  binding: NukoPersistedDraftAnswerBinding | null | undefined,
): NukoDraftAnswerBinding | null {
  if (binding == null) return null;
  if (binding.kind === "message") return binding;
  return binding.explicit === true ? (binding as NukoDraftAnswerBinding) : null;
}

/** Narrow draft summary for card targeting so typing does not re-render whole chat screens. */
export interface NukoDraftAnswerMeta {
  readonly hasText: boolean;
  readonly isSlash: boolean;
  readonly isOverlong: boolean;
  readonly hasAttachmentsOrContext: boolean;
  readonly freshContext: boolean;
}

export function nukoDraftAnswerMeta(input: {
  readonly text: string;
  readonly hasAttachmentsOrContext: boolean;
  readonly freshContext: boolean;
  readonly maxChars: number;
}): NukoDraftAnswerMeta {
  const trimmed = input.text.trim();
  return {
    hasText: trimmed !== "",
    isSlash: trimmed.startsWith("/"),
    isOverlong: trimmed.length > input.maxChars,
    hasAttachmentsOrContext: input.hasAttachmentsOrContext,
    freshContext: input.freshContext,
  };
}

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
  const meta = nukoDraftAnswerMeta(input);
  if (meta.hasAttachmentsOrContext || meta.freshContext) return false;
  if (!meta.hasText) return true;
  return !meta.isSlash && !meta.isOverlong;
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
 * draft whose card closed elsewhere until the owner picks `next` or a message), `loading` (holding a
 * question-bound non-text-eligible draft until live card state arrives), or `none`.
 */
export type NukoComposerAnswerState =
  | { readonly kind: "none" }
  | { readonly kind: "loading"; readonly questionId: string; readonly question: string }
  | { readonly kind: "answering"; readonly questionId: string; readonly question: string }
  | {
      readonly kind: "answered";
      readonly questionId: string;
      readonly question: string;
      readonly closed?: true;
      readonly next: { readonly questionId: string; readonly question: string } | null;
    };

export function nukoComposerAnswerState(input: {
  /** `undefined`: live state still loading. `null`: settled response from a server without cards. */
  readonly questions: ReadonlyArray<NukoBotQuestion> | null | undefined;
  readonly choice: NukoAnswerChoice | undefined;
  readonly meta: NukoDraftAnswerMeta;
  readonly binding: NukoDraftAnswerBinding | null | undefined;
}): NukoComposerAnswerState {
  const { meta } = input;
  if (meta.freshContext) return { kind: "none" };
  if (!meta.hasText) {
    if (meta.hasAttachmentsOrContext || input.questions === null || input.questions === undefined) {
      return { kind: "none" };
    }
    const target = nukoAnswerTarget(input.questions, input.choice);
    return target === null
      ? { kind: "none" }
      : { kind: "answering", questionId: target.questionId, question: target.question };
  }
  if (meta.isSlash) return { kind: "none" };
  const binding = nukoNormalizeDraftAnswerBinding(input.binding);
  if (binding?.kind !== "question") return { kind: "none" };
  // Older server without question cards: do not advertise a card that cannot be answered.
  if (input.questions === null) return { kind: "none" };
  const canAnswerByText = !meta.hasAttachmentsOrContext && !meta.isOverlong;
  if (input.questions === undefined) {
    return canAnswerByText
      ? { kind: "answering", questionId: binding.questionId, question: binding.question }
      : { kind: "loading", questionId: binding.questionId, question: binding.question };
  }
  const bound = input.questions.find((question) => question.questionId === binding.questionId);
  if (bound?.status === "open" && bound.closed === undefined) {
    return canAnswerByText
      ? { kind: "answering", questionId: bound.questionId, question: bound.question }
      : { kind: "none" };
  }
  // Keep holding a closed card's draft even if attachments or length were added before deciding.
  const nextOpen = canAnswerByText ? newestOpenQuestion(input.questions) : null;
  return {
    kind: "answered",
    questionId: binding.questionId,
    question: bound?.question ?? binding.question,
    ...(bound?.closed !== undefined ? { closed: true as const } : {}),
    next:
      nextOpen === null ? null : { questionId: nextOpen.questionId, question: nextOpen.question },
  };
}

/** What a new draft locks to when the owner begins typing from an empty composer. */
export function nukoAnswerOnDraftStart(
  state: NukoComposerAnswerState | null,
): NukoDraftAnswerBinding {
  return state?.kind === "answering"
    ? {
        kind: "question",
        questionId: state.questionId,
        question: state.question,
        explicit: true,
      }
    : { kind: "message" };
}

/**
 * Resolves the draft binding when dictation finishes: honors any explicit choice made since
 * recording started ("Send a message instead" or picking another card) instead of re-attaching
 * a card captured when recording began.
 */
export function nukoResolveDictationBinding(input: {
  readonly captured: NukoDraftAnswerBinding | undefined;
  readonly currentChoice: NukoAnswerChoice | undefined;
  readonly currentOnStart: NukoDraftAnswerBinding | undefined;
}): NukoDraftAnswerBinding | undefined {
  const { captured, currentChoice, currentOnStart } = input;
  if (captured?.kind === "question") {
    return currentChoice?.questionId === captured.questionId
      ? captured
      : (currentOnStart ?? { kind: "message" });
  }
  return currentOnStart ?? captured;
}

/** The newest open card, or null if none are open. */
function newestOpenQuestion(
  questions: ReadonlyArray<NukoBotQuestion> | undefined,
): NukoBotQuestion | null {
  let newest: NukoBotQuestion | null = null;
  for (const question of questions ?? []) {
    if (question.status !== "open" || question.closed !== undefined) continue;
    if (newest === null || question.createdAt > newest.createdAt) newest = question;
  }
  return newest;
}

/** The card typed words answer: only the open card the owner explicitly picked, or null for a plain message. */
export function nukoAnswerTarget(
  questions: ReadonlyArray<NukoBotQuestion> | undefined,
  choice: NukoAnswerChoice | undefined,
): NukoBotQuestion | null {
  if (choice?.kind !== "card") return null;
  return (
    (questions ?? []).find(
      (question) =>
        question.status === "open" &&
        question.closed === undefined &&
        question.questionId === choice.questionId,
    ) ?? null
  );
}

/** An option's letter on a question card: A, B, C and on. */
export const nukoOptionLetter = (index: number) => String.fromCharCode(65 + index);

/**
 * Card display state: `open`, `closed` (dismissed by the owner or resolved by the Bot), `answered`
 * (with delivery state), or `unknown` while state has not loaded.
 */
export function nukoQuestionCardView(question: NukoBotQuestion | undefined):
  | { readonly status: "unknown" | "open" }
  | {
      readonly status: "closed";
      readonly by: "owner" | "bot";
      readonly reason: string | null;
    }
  | {
      readonly status: "answered";
      readonly picked: ReadonlyArray<number>;
      readonly text: string | null;
      readonly delivery: "waiting" | "delivered" | "failed";
      readonly answeredBy: { readonly botThreadId: string; readonly name: string } | null;
    } {
  if (question === undefined) return { status: "unknown" };
  if (question.closed !== undefined) {
    return {
      status: "closed",
      by: question.closed.by,
      reason: question.closed.reason ?? null,
    };
  }
  if (question.status === "open") return { status: "open" };
  const answer = question.answer;
  return {
    status: "answered",
    picked: question.picked ?? (answer !== null && "option" in answer ? [answer.option] : []),
    text: answer !== null && "text" in answer ? answer.text : null,
    delivery:
      question.delivery === "failed"
        ? "failed"
        : question.delivery === "pending" || question.delivery === "sent"
          ? "waiting"
          : "delivered",
    answeredBy: question.answeredBy ?? null,
  };
}

/**
 * The options ticked on each open multiple-choice card, by question id, until the owner sends them.
 * Module state, so the message box's Send can add his typed words to the card's ticks. Clients
 * save it beside their drafts: a typed answer restored after a restart keeps its ticks.
 */
const ticked = new Map<string, ReadonlyArray<number>>();
const tickListeners = new Set<() => void>();
/** Cards answered on another device leave their ticks behind; keep only the newest. */
const TICKED_CARDS_MAX = 50;
const isTicks = (value: unknown): value is ReadonlyArray<number> =>
  Array.isArray(value) && value.length > 0 && value.every((index) => Number.isInteger(index));
export const nukoQuestionTicks = {
  get: (questionId: string): ReadonlyArray<number> => ticked.get(questionId) ?? NO_TICKS,
  toggle: (questionId: string, option: number) => {
    const now = ticked.get(questionId) ?? NO_TICKS;
    const next = now.includes(option)
      ? now.filter((index) => index !== option)
      : [...now, option].sort((left, right) => left - right);
    ticked.delete(questionId);
    if (next.length > 0) ticked.set(questionId, next);
    for (const stale of [...ticked.keys()].slice(0, Math.max(0, ticked.size - TICKED_CARDS_MAX))) {
      ticked.delete(stale);
    }
    for (const listener of tickListeners) listener();
  },
  /** Saved ticks, loaded at start; a card ticked since then keeps its own. */
  hydrate: (saved: unknown) => {
    if (typeof saved !== "object" || saved === null) return;
    for (const [questionId, ticks] of Object.entries(saved)) {
      if (!ticked.has(questionId) && isTicks(ticks)) ticked.set(questionId, ticks);
    }
    for (const listener of tickListeners) listener();
  },
  snapshot: (): Record<string, ReadonlyArray<number>> => Object.fromEntries(ticked),
  clear: (questionId: string) => {
    if (!ticked.delete(questionId)) return;
    for (const listener of tickListeners) listener();
  },
  subscribe: (listener: () => void) => {
    tickListeners.add(listener);
    return () => {
      tickListeners.delete(listener);
    };
  },
};
const NO_TICKS: ReadonlyArray<number> = [];

/** Typed words as a card's answer: with the options ticked on a multiple-choice card, if any. */
export const nukoTypedAnswer = (
  ticks: ReadonlyArray<number>,
  text: string,
): NukoBotQuestionAnswer => (ticks.length === 0 ? { text } : { options: [...ticks], text });

/**
 * The cards the chat cannot draw at the Bot's tool result, because the result was never saved:
 * clients show them above the composer while they still need the owner or wait for the Bot.
 */
export const nukoComposerQuestions = (questions: ReadonlyArray<NukoBotQuestion> | undefined) =>
  (questions ?? [])
    .filter(
      (question) =>
        (question.aboveComposer ?? question.unanchored) &&
        question.closed === undefined &&
        (question.status === "open" || question.delivery !== "delivered"),
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));

/** Starts the id of the message that carries the owner's answer to a question card. */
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

/**
 * The question id carried by a card-answer message (`nuko-question-answer:<id>` or
 * `nuko-question-answer:<id>:<attempt>`), or null for any other message.
 */
export function nukoQuestionAnswerQuestionId(messageId: string): string | null {
  if (!messageId.startsWith(NUKO_QUESTION_ANSWER_MESSAGE_PREFIX)) return null;
  const rest = messageId.slice(NUKO_QUESTION_ANSWER_MESSAGE_PREFIX.length);
  const questionId = rest.replace(/:[1-9]\d*$/, "");
  return questionId === "" ? null : questionId;
}

const NUKO_DRAFT_CHANGE_MESSAGE_PREFIX = "nuko-draft-reply:";

export const nukoIsCardMessage = (messageId: string) =>
  nukoIsQuestionAnswerMessage(messageId) || messageId.startsWith(NUKO_DRAFT_CHANGE_MESSAGE_PREFIX);

export function nukoDraftChangeWords(message: {
  readonly id: string;
  readonly text: string;
}): string | null {
  if (!message.id.startsWith(NUKO_DRAFT_CHANGE_MESSAGE_PREFIX)) return null;
  const start = /^(?:>.*\n)+\n/u.exec(message.text)?.[0].length ?? 0;
  const note = message.text.lastIndexOf("\n\n> Nuko: ");
  return note < start ? null : message.text.slice(start, note);
}

/**
 * Marks a divider-only card-answer message kept in a Bot's chat solely to render its model-switch
 * or fresh-session divider; clients hide the bubble itself because the card already shows the answer.
 */
const foldedCardAnswerMessages = new WeakSet<object>();

export function nukoMarkFoldedCardAnswerMessage<Message extends object>(message: Message): Message {
  foldedCardAnswerMessages.add(message);
  return message;
}

export const nukoIsFoldedCardAnswerMessage = (message: object | undefined): boolean =>
  message !== undefined && foldedCardAnswerMessages.has(message);

/** Compact answer summary from a question card's structured state, or null if not answered. */
function nukoQuestionCardAnswerText(question: NukoBotQuestion | undefined): string | null {
  const view = nukoQuestionCardView(question);
  if (question === undefined || view.status !== "answered") return null;
  const options = nukoQuestionOptions(question);
  const picked = view.picked
    .map((index) => {
      const letter = nukoOptionLetter(index);
      const label = options[index]?.label;
      return label === undefined ? letter : `${letter}. ${label}`;
    })
    .join(", ");
  const typed = view.text?.trim() ?? "";
  if (picked !== "" && typed !== "") return `${picked}: ${typed}`;
  if (picked !== "") return picked;
  if (typed !== "") return typed;
  return null;
}

/**
 * Compact display text for a queued card-answer message: prefers the structured `question` state
 * when loaded; otherwise strips only the leading quoted question block and keeps the owner's own text
 * without copying any Bot-authored lines out of the quote.
 */
export function nukoQuestionAnswerDisplayText(text: string, question?: NukoBotQuestion): string {
  const fromCard = nukoQuestionCardAnswerText(question);
  if (fromCard !== null) return fromCard;
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  let quoteEnd = 0;
  while (
    quoteEnd < lines.length &&
    (lines[quoteEnd] === ">" || lines[quoteEnd]!.startsWith("> "))
  ) {
    quoteEnd += 1;
  }
  if (quoteEnd === 0) return text.trim();
  const own = lines.slice(quoteEnd).join("\n").trim();
  return own === "" ? text.trim() : own;
}
