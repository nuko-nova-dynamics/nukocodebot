import type { NukoMemorySave } from "@t3tools/contracts";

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
