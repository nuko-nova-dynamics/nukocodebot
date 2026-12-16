const CARDS_GAP = 12;
const CARDS_SHARE = 0.4;

interface ComposerCardsGeometry {
  readonly screenAreaHeight: number;
  readonly navigationHeaderHeight: number;
  readonly bottomInset: number;
  /** How far the keyboard covers the screen. */
  readonly keyboardHeight: number;
  /** The part of the stack's bottom padding the keyboard covers once fully open. */
  readonly keyboardOffset: number;
  /** 0 with the keyboard closed, 1 fully open. */
  readonly keyboardProgress: number;
  /** The panels above the cards (an approval, a question, worker requests), as last measured. */
  readonly aboveHeight: number;
}

/** The height between the header and the keyboard that the panels above the cards leave. */
function slotRoom(input: ComposerCardsGeometry): number {
  "worklet";
  const keyboard = Math.max(0, input.keyboardHeight);
  const progress = Math.max(0, Math.min(1, input.keyboardProgress));
  // The sticky composer rises by the keyboard less the bottom padding the keyboard covers.
  const lift = Math.max(0, keyboard - Math.max(0, input.keyboardOffset) * progress);
  return (
    input.screenAreaHeight -
    input.navigationHeaderHeight -
    input.bottomInset -
    lift -
    Math.max(0, input.aboveHeight) -
    CARDS_GAP
  );
}

/**
 * How tall the stack of stranded question cards above the message box may be: what the header,
 * the keyboard, the panels above and the stack below the cards (the "Answering:" line and the
 * message box) leave, and never more than 40% of the height above the keyboard, as on web. The
 * cards' own height is not an input, so cards coming and going never leave it stale.
 */
export function deriveNukoComposerCardsMaxHeight(
  input: ComposerCardsGeometry & {
    /** The stack below the cards, as last measured. */
    readonly belowHeight: number;
  },
): number {
  "worklet";
  const visible = Math.max(
    0,
    input.screenAreaHeight -
      input.navigationHeaderHeight -
      input.bottomInset -
      Math.max(0, input.keyboardHeight),
  );
  const room = slotRoom(input) - Math.max(0, input.belowHeight);
  return Math.max(0, Math.min(room, visible * CARDS_SHARE));
}

export function deriveNukoAnswerLineFits(
  input: ComposerCardsGeometry & {
    readonly composerHeight: number;
    readonly answerHeight: number;
  },
): boolean {
  "worklet";
  const answer = Math.max(0, input.answerHeight);
  return answer === 0 || slotRoom(input) >= Math.max(0, input.composerHeight) + answer;
}

/**
 * How tall the cards and the stack below them may be together. Layout shrinks the cards within it
 * in the same frame the stack below grows, before a new measurement arrives; a stack taller than
 * the room is never cut.
 */
export function deriveNukoComposerSlotMaxHeight(
  input: ComposerCardsGeometry & { readonly belowHeight: number },
): number {
  "worklet";
  return Math.max(slotRoom(input), Math.max(0, input.belowHeight));
}
