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
  return visible >= Math.min(entry.boundingClientRect.height, view) / 2;
}
