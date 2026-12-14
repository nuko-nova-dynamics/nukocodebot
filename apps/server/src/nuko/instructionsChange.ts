import { countDiff, lines } from "./lineDiff.ts";

/** How many of the non-blank lines in `before` a change drops: the share a card and a guard read. */
export interface NukoInstructionsRemoval {
  readonly lines: number;
  readonly of: number;
}

/**
 * A change that drops most of the instructions: more than half their lines, and at least three, so
 * rewording a short list stays routine. A Bot sending one paragraph as the whole text trips it.
 */
export const nukoRemovesMost = (removal: NukoInstructionsRemoval) =>
  removal.lines >= 3 && removal.lines * 2 > removal.of;

/** Lines of `before` missing from `after`, counting repeats; moving a line removes nothing. */
export const nukoInstructionsRemoval = (before: string, after: string): NukoInstructionsRemoval => {
  const beforeLines = lines(withLf(before));
  return {
    lines: countDiff(beforeLines, lines(withLf(after))).removed.length,
    of: beforeLines.length,
  };
};

// A file saved with CRLF endings still has the same lines after a rewrite with LF.
const withLf = (text: string) => text.replaceAll("\r\n", "\n");

export interface NukoInstructionsEdit {
  readonly oldText: string;
  readonly newText: string;
}

/** `text` with each edit applied in order, or why one cannot be: each oldText must occur once. */
export const nukoApplyInstructionsEdits = (
  text: string,
  edits: ReadonlyArray<NukoInstructionsEdit>,
): { readonly text: string } | { readonly error: string } => {
  let next = text;
  for (const [index, edit] of edits.entries()) {
    const label = edits.length === 1 ? "oldText" : `Edit ${index + 1}'s oldText`;
    const at = next.indexOf(edit.oldText);
    if (at === -1) {
      return {
        error: `${label} is not in your instructions. Copy it exactly from t3_bot_memory_read.`,
      };
    }
    if (next.indexOf(edit.oldText, at + 1) !== -1) {
      return {
        error: `${label} appears more than once in your instructions. Include more of the line so it matches one place.`,
      };
    }
    next = next.slice(0, at) + edit.newText + next.slice(at + edit.oldText.length);
  }
  return { text: next };
};
