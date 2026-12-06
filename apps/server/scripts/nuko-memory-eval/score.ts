import { factWords } from "../../src/nuko/memory/hygiene.ts";
import { TURN_RECALL_FRAME } from "../../src/nuko/memory/turnMemory.ts";
import type { EvalCase, FactPattern } from "./cases.ts";

const {
  aboutJulio: ABOUT_JULIO,
  footer: FOOTER,
  heading: HEADING,
  missed: MISSED,
  outageNotice: OUTAGE_NOTICE,
  searchHint: SEARCH_HINT,
} = TURN_RECALL_FRAME;

/** What a turn's prompt received from memory, read back from the text the turn appended. */
export interface Injected {
  /** Hindsight and Graphiti lines, in the order the turn shows them. */
  readonly memory: ReadonlyArray<string>;
  /** Honcho's "About Julio" lines. */
  readonly julio: ReadonlyArray<string>;
  /** Banks and graphs the turn named as not answering in time. */
  readonly missed: ReadonlyArray<string>;
  readonly outage: boolean;
}

const frameEnd = SEARCH_HINT + FOOTER;
const noMemory = (): Injected => ({ memory: [], julio: [], missed: [], outage: false });

export function parseInjected(prompt: string, base: string): Injected {
  // The eval passes precisely the same base as the turn. A mismatch is not a recall sample.
  if (!prompt.startsWith(base)) return noMemory();
  const added = prompt.slice(base.length);
  if (added === OUTAGE_NOTICE) return { ...noMemory(), outage: true };
  if (!added.startsWith(HEADING) || !added.endsWith(frameEnd)) return noMemory();

  const lines = added.slice(HEADING.length, -frameEnd.length).split("\n");
  if (lines.pop() !== "") return noMemory();
  const memory: string[] = [];
  const julio: string[] = [];
  let missed: string[] = [];
  let section: "memory" | "julio" = "memory";
  for (const [index, line] of lines.entries()) {
    if (line === ABOUT_JULIO.trimEnd() && section === "memory") section = "julio";
    else if (line.startsWith(MISSED) && index === lines.length - 1) {
      missed = line
        .slice(MISSED.length)
        .split(", ")
        .map((name) => name.trim());
    } else if (line.startsWith('"')) {
      try {
        const text: unknown = JSON.parse(line);
        if (typeof text !== "string") return noMemory();
        (section === "memory" ? memory : julio).push(text);
      } catch {
        return noMemory();
      }
    } else return noMemory();
  }
  return { memory, julio, missed, outage: false };
}

const matchesAny = (text: string, patterns: ReadonlyArray<FactPattern>) =>
  patterns.some((pattern) => pattern.test(text));

function overlapOfWords(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** The share of two lines' distinct words they have in common. */
export const wordOverlap = (a: string, b: string) =>
  overlapOfWords(new Set(factWords(a)), new Set(factWords(b)));

const OVERLAP_THRESHOLD = 0.6;

/** Lexical overlap, independent of word order or whether the claims agree. */
export const overlapping = (a: string, b: string, threshold = OVERLAP_THRESHOLD) =>
  wordOverlap(a, b) >= threshold;

export interface CaseScore {
  readonly lines: number;
  /** 1-based rank of the first line that answers part of the question; undefined when none does. */
  readonly firstHit: number | undefined;
  /** Share of the answer's facts found anywhere in the lines; undefined when the case expects none. */
  readonly recall: number | undefined;
  /** Share of lines that answer or relate to the question. */
  readonly precision: number | undefined;
  readonly stale: ReadonlyArray<string>;
  /** Historical JSON metric: ≥0.6 distinct-word overlap, not whether the claims agree. */
  readonly duplicatePairs: number;
}

export function scoreCase(evalCase: EvalCase, injected: Injected): CaseScore {
  const lines = [...injected.memory, ...injected.julio];
  const answers = evalCase.expect.flat();
  const hitIndex = lines.findIndex((line) => matchesAny(line, answers));
  const relevant = [...answers, ...(evalCase.related ?? [])];
  const tokenized = lines.map((text) => new Set(factWords(text)));
  let duplicatePairs = 0;
  for (let i = 0; i < tokenized.length; i++) {
    const left = tokenized[i]!;
    for (let j = i + 1; j < tokenized.length; j++) {
      if (overlapOfWords(left, tokenized[j]!) >= OVERLAP_THRESHOLD) {
        duplicatePairs += 1;
      }
    }
  }
  return {
    lines: lines.length,
    firstHit: hitIndex === -1 ? undefined : hitIndex + 1,
    recall:
      evalCase.expect.length === 0
        ? undefined
        : evalCase.expect.filter((group) => lines.some((line) => matchesAny(line, group))).length /
          evalCase.expect.length,
    precision:
      lines.length === 0
        ? undefined
        : lines.filter((line) => matchesAny(line, relevant)).length / lines.length,
    stale: lines.filter((line) => matchesAny(line, evalCase.stale ?? [])),
    duplicatePairs,
  };
}

export function percentile(values: ReadonlyArray<number>, p: number) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = ((sorted.length - 1) * p) / 100;
  const low = Math.floor(rank);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (rank - low);
}

export const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? Number.NaN : values.reduce((sum, value) => sum + value, 0) / values.length;
