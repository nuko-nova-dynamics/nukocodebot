const CARDS_GAP = 12;
const CARDS_SHARE = 0.4;

/**
 * How tall the stack of stranded question cards above the message box may be: what the header,
 * the keyboard and the stack below the cards (the "Answering:" line and the message box) leave,
 * and never more than 40% of the height above the keyboard, as on web. The cards' own height is not
 * an input, so cards coming and going never leave it stale.
 */
export function deriveNukoComposerCardsMaxHeight(input: {
  readonly screenAreaHeight: number;
  readonly navigationHeaderHeight: number;
  readonly bottomInset: number;
  /** How far the keyboard covers the screen. */
  readonly keyboardHeight: number;
  /** The part of the stack's bottom padding the keyboard covers once fully open. */
  readonly keyboardOffset: number;
  /** 0 with the keyboard closed, 1 fully open. */
  readonly keyboardProgress: number;
  /** The stack below the cards, as last measured. */
  readonly belowHeight: number;
}): number {
  "worklet";
  const keyboard = Math.max(0, input.keyboardHeight);
  const progress = Math.max(0, Math.min(1, input.keyboardProgress));
  // The sticky composer rises by the keyboard less the bottom padding the keyboard covers.
  const lift = Math.max(0, keyboard - Math.max(0, input.keyboardOffset) * progress);
  const visible = Math.max(
    0,
    input.screenAreaHeight - input.navigationHeaderHeight - input.bottomInset - keyboard,
  );
  const room =
    input.screenAreaHeight -
    input.navigationHeaderHeight -
    input.bottomInset -
    lift -
    Math.max(0, input.belowHeight) -
    CARDS_GAP;
  return Math.max(0, Math.min(room, visible * CARDS_SHARE));
}
