/** The rows of a Bot's chat that show a `send_to_user` message; their id is the tool item's id. */
const sentRows = new WeakSet<object>();

export function nukoMarkSentMessageRow<Row extends object>(row: Row): Row {
  sentRows.add(row);
  return row;
}

export const nukoIsSentMessageRow = (row: object): boolean => sentRows.has(row);

interface Box {
  readonly height: number;
}

/**
 * Whether a bubble counts as seen: at least half of it is on screen, or, for a bubble taller
 * than the view, it fills at least half the view.
 */
export function nukoBubbleOnScreen(entry: {
  readonly boundingClientRect: Box;
  readonly intersectionRect: Box;
  readonly rootBounds: Box | null;
}): boolean {
  const visible = entry.intersectionRect.height;
  if (visible <= 0) return false;
  const view = entry.rootBounds?.height ?? Number.POSITIVE_INFINITY;
  // A pixel of slack: the observer fires at the threshold, which subpixel layout can round below.
  return visible + 1 >= Math.min(entry.boundingClientRect.height, view) / 2;
}

/** The share of a bubble that must show for `nukoBubbleOnScreen`, as an observer threshold. */
export function nukoSeenRatio(bubbleHeight: number, viewHeight: number | undefined): number {
  if (bubbleHeight <= 0 || viewHeight === undefined) return 0.5;
  return Math.min(0.5, viewHeight / (2 * bubbleHeight));
}
