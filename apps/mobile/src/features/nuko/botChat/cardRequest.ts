/**
 * A card's answer (Update, Not now, Undo) that did not come back: the request failed or the
 * connection dropped, so whether it landed is unknown. `seen` is the live state the card had
 * when it failed; the card waits for a newer one before it offers the action again.
 */
export interface NukoCardRequestFailure {
  readonly seen: unknown;
}

/**
 * Whether a card still waits to learn what its failed request did. It stops waiting once the
 * card's live state arrives again after the failure, and then shows that state: applied, still
 * open, or undone.
 */
export function nukoCardOutcomeUnknown(
  failure: NukoCardRequestFailure | null,
  current: unknown,
): boolean {
  return failure !== null && (current === null || current === failure.seen);
}
