import * as DateTime from "effect/DateTime";

import { detectClaimRelationship } from "../../rsi/knowledge.ts";
import type { DayReviewResolved } from "../../dayReview/types.ts";
import type { EngineName } from "../engines.ts";
import { sameWording, untilDayFromText } from "../hygiene.ts";
import {
  extractMachineMentions,
  extractServiceMentions,
  parseScopedMemory,
  scopesEqualForRetire,
  stripMemoryEnvelope,
} from "../scope.ts";
import { excludedFromCleanup } from "./exclusions.ts";

/** One stored line the nightly cleanup weighs, already read from one engine and memory. */
export interface CleanupLine {
  readonly engine: EngineName;
  readonly memory: "own" | "shared";
  /** The engine's own id for the line. */
  readonly id: string;
  /** The full stored text, kept whole for the log and Undo. */
  readonly text: string;
  readonly source?: string | undefined;
  readonly savedAt?: number | undefined;
  /** When the engine ingested it (Hindsight's `created_at`); unset when the engine gave none. */
  readonly ingestedAt?: number | undefined;
  /** The engine's ingest-time filter proved it was ingested before this instant (epoch ms). */
  readonly ingestedBeforeMs?: number | undefined;
  /** The engine's source document id, when it returns one. */
  readonly documentId?: string | undefined;
  readonly expiresAtMs?: number | undefined;
  /** The engine and the expiry store say it never ends (see `ListedLine.permanent`). */
  readonly permanent?: true | undefined;
}

/**
 * The only reasons a line goes: its own end date passed, the day review saw the PR its pending
 * status names merge or close after the engine ingested the line, or it is an exact copy of a line
 * that stays.
 */
export type CleanupReason = "until-passed" | "day-review" | "duplicate";

export interface CleanupCandidate {
  readonly line: CleanupLine;
  readonly reason: CleanupReason;
  /** Why, in a few words: the date that passed, the PR and when it settled. */
  readonly detail: string;
  /** The copy that stays, for a duplicate; null otherwise. */
  readonly kept: CleanupLine | null;
}

/**
 * What a Hindsight line says: its stored text without the `[Scope: …]` header, engine dates or
 * `(until …)`. Nothing else is cut: a `| Where: …` in the stored text is part of the fact, since
 * the cleanup reads stored text from list and get-by-id responses, never formatted recall output.
 */
export const claimText = (text: string) => stripMemoryEnvelope(text);

// A PR named so it cannot be another repo's: `owner/repo#N` or its github.com URL. A bare `#N`
// never counts.
const CANONICAL_PR =
  /(?<![\w.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b|https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})\b/gu;

/** The canonical PR references in `text`, as lower-case `owner/repo#N`. */
const canonicalPrRefs = (text: string): ReadonlyArray<string> => {
  const refs = new Set<string>();
  for (const match of text.matchAll(CANONICAL_PR)) {
    const repo = match[1] ?? match[3];
    const number = match[2] ?? match[4];
    if (repo !== undefined && number !== undefined) refs.add(`${repo.toLowerCase()}#${number}`);
  }
  return [...refs];
};

const MODEL_OR_PROVIDER =
  /\b(?:claude|opus|sonnet|haiku|fable|gpt-?\d[\w.-]*|codex|gemini|openai|anthropic|llama|mistral|deepseek|grok)\b/iu;
const ROUTINE = /\b(?:routines?|heartbeats?|cron\s+jobs?|launchd|systemd)\b/iu;
/**
 * Tools by name: Nuko's own `t3_*` tools and a fixed list of CLIs and services the fleet runs. A
 * backticked phrase alone names no tool.
 */
const KNOWN_TOOLS = [
  "git",
  "gh",
  "pnpm",
  "npm",
  "bun",
  "vp",
  "vite",
  "vitest",
  "docker",
  "ssh",
  "tailscale",
  "launchctl",
  "systemctl",
  "brew",
  "mise",
  "fnm",
  "uv",
  "ruff",
  "tsrs",
  "instabox",
  "hindsight",
  "graphiti",
  "honcho",
  "executor",
  "expo",
  "xcode",
  "playwright",
];
const TOOL = new RegExp(
  `\\bt3_[a-z_]+\\b|(?<![\\w./-])(?:${KNOWN_TOOLS.join("|")})(?![\\w/-])`,
  "iu",
);

/**
 * Whether a line names a work subject the code can see: a machine, a service, a canonical PR, a
 * model or provider, a routine, or a known tool. Only such lines are weighed at all; standing
 * rules, preferences and decisions about people are left alone.
 */
const namesWorkSubject = (text: string): boolean => {
  const scope = parseScopedMemory(text).scope;
  if (scope?.service !== undefined || scope?.machine !== undefined) return true;
  const body = claimText(text);
  return (
    extractMachineMentions(body).length > 0 ||
    extractServiceMentions(body).length > 0 ||
    canonicalPrRefs(body).length > 0 ||
    MODEL_OR_PROVIDER.test(body) ||
    ROUTINE.test(body) ||
    TOOL.test(body)
  );
};

/**
 * Whether the cleanup may weigh this line at all: a Hindsight or Graphiti line that passed the
 * exclusions and names a work subject. Every other line is skipped and never named.
 */
export const eligibleForCleanup = (line: CleanupLine) =>
  (line.engine === "hindsight" || line.engine === "graphiti") &&
  !excludedFromCleanup(line.text) &&
  namesWorkSubject(line.text);

/** The line's own `(until YYYY-MM-DD)` day in its stored text, for the log. */
const untilDay = (line: Pick<CleanupLine, "text">) => untilDayFromText(line.text);

/**
 * The exact-duplicate form: the stored claim without its `[Scope:]`/`[Source:]` envelope (scope is
 * compared on its own), whitespace runs collapsed and trimmed, nothing else; stored date
 * qualifiers such as "true from …" and `(until …)` still count.
 */
const duplicateForm = (text: string) => normalizeWhitespace(parseScopedMemory(text).body);

/** Collapses runs of whitespace and trims; case and punctuation stay. */
export const normalizeWhitespace = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * The day a Nuko expiry ends on. A deadline is `isoDayEndMs(day)`, noon UTC of the next day, so
 * its day is the UTC date 36 hours earlier. A timed expiry (a transient status's 24 hours) ends
 * on its own UTC date, so cleanup never removes it before it expires.
 */
const endDayOf = (expiresAtMs: number) =>
  DateTime.formatIso(
    DateTime.makeUnsafe(
      expiresAtMs % 86_400_000 === 12 * 3_600_000 ? expiresAtMs - 36 * 3_600_000 : expiresAtMs,
    ),
  ).slice(0, 10);

/**
 * The day a line ends, only as proved: the fact's own `nuko_until` metadata or the expiry store's
 * row for its exact document id (`expiresAtMs`). Without that proof it has no end day and is
 * never expired; a `(until …)` in the text or a store row matched by wording proves nothing.
 */
export const endDay = (line: CleanupLine): string | undefined =>
  line.expiresAtMs === undefined ? undefined : endDayOf(line.expiresAtMs);

const scopeKey = (text: string) => {
  const scope = parseScopedMemory(text).scope;
  return scope === undefined
    ? null
    : [scope.service, scope.account, scope.machine, scope.purpose].map(
        (value) => value?.toLowerCase() ?? null,
      );
};

/**
 * The engine's authoritative expiry: its date, "permanent", or null when unknown. A line with an
 * unknown expiry is never a duplicate: two copies that may end on different days are not copies.
 */
const effectiveExpiry = (line: CleanupLine): number | "permanent" | null =>
  line.expiresAtMs ?? (line.permanent === true ? "permanent" : null);

/** Same engine, memory, scope header, visible `until`, engine expiry and exact-duplicate form. */
const duplicateKey = (line: CleanupLine) =>
  JSON.stringify([
    line.engine,
    line.memory,
    scopeKey(line.text),
    untilDay(line) ?? null,
    effectiveExpiry(line),
    duplicateForm(line.text),
  ]);

/** Whether a line can be weighed as a copy at all: it says something and its expiry is known. */
const duplicable = (line: CleanupLine) =>
  duplicateForm(line.text) !== "" && effectiveExpiry(line) !== null;

const sameScopeHeader = (a: CleanupLine, b: CleanupLine) =>
  scopesEqualForRetire(parseScopedMemory(a.text).scope, parseScopedMemory(b.text).scope);

export const isExactDuplicate = (line: CleanupLine, kept: CleanupLine) =>
  line.id !== kept.id &&
  duplicable(line) &&
  duplicable(kept) &&
  duplicateKey(line) === duplicateKey(kept) &&
  sameScopeHeader(line, kept);

/** The copy to keep: the one with a source, then the newest, then the lowest id. */
export const keeperOf = (a: CleanupLine, b: CleanupLine): CleanupLine => {
  if ((a.source !== undefined) !== (b.source !== undefined)) return a.source === undefined ? b : a;
  if ((a.savedAt ?? -1) !== (b.savedAt ?? -1)) return (a.savedAt ?? -1) > (b.savedAt ?? -1) ? a : b;
  return a.id <= b.id ? a : b;
};

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const PR_REF = String.raw`(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,7}|https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d{1,7}\/?)`;
const PENDING_STATE = String.raw`(?:open|pending|unmerged|in\s+review|under\s+review|not\s+(?:yet\s+)?merged(?:\s+yet)?|(?:waiting|awaiting)(?:\s+(?:for|on))?\s+(?:review|merge|merging))`;

/**
 * The whole claim, and nothing more, is that one canonical PR is still pending: `owner/repo#N is
 * open`, `PR owner/repo#N is waiting for review`, `<PR URL> is still awaiting merge`. Anchored at
 * both ends, so "the production rollout for owner/repo#N is waiting on approval" never matches.
 */
const PENDING_PR_CLAIM = new RegExp(
  String.raw`^(?:(?:PR|Pull\s+request)\s+)?(${PR_REF})\s+is\s+(?:still\s+)?${PENDING_STATE}\.?$`,
  "iu",
);

/** The one PR a whole-claim pending status names, as lower-case `owner/repo#N`, or null. */
const pendingPrClaim = (line: Pick<CleanupLine, "text">): string | null => {
  const match = PENDING_PR_CLAIM.exec(claimText(line.text));
  return match?.[1] === undefined ? null : (canonicalPrRefs(match[1])[0] ?? null);
};

/** The day reviews' settled PRs by lower-case `owner/repo#N`. */
const resolvedIndex = (resolved: ReadonlyArray<DayReviewResolved>) => {
  const byRef = new Map<string, DayReviewResolved>();
  for (const fact of resolved) {
    if (fact.repo === null || fact.number === null || fact.resolvedAt === null) continue;
    byRef.set(`${fact.repo.toLowerCase()}#${fact.number}`, fact);
  }
  return byRef;
};

/**
 * When the PR a line's whole-claim pending status names merged, in epoch ms, or null:
 * the instant the engine must prove it ingested the line before.
 */
export const settledAtFor = (
  line: Pick<CleanupLine, "text">,
  resolved: ReadonlyArray<DayReviewResolved>,
): number | null => {
  const ref = pendingPrClaim(line);
  const fact = ref === null ? undefined : resolvedIndex(resolved).get(ref);
  const at = fact?.resolvedAt == null ? NaN : Date.parse(fact.resolvedAt);
  return fact?.kind === "pr_merged" && Number.isFinite(at) ? at : null;
};

export interface CleanupJudgeInput {
  /** Today's date in America/New_York, `YYYY-MM-DD`. */
  readonly today: string;
  /** What the recent day reviews saw merge or close. */
  readonly resolved: ReadonlyArray<DayReviewResolved>;
  /** True for a line the owner restored with Undo: it is never removed again. */
  readonly restored: (line: CleanupLine) => boolean;
  /**
   * Lines a removal must not contradict: the memory's eligible lines and every line the owner
   * restored. A line in a contradiction is never removed. A search round adds what it fetched
   * with `addEvidence` before any of it is judged.
   */
  readonly evidence: ReadonlyArray<CleanupLine>;
}

/**
 * The rules, one line at a time, so a line found on a later search round is judged on its own:
 * its own `until` date, its own PR reference and save time, or an exact copy of the actual kept line.
 */
export const makeCleanupJudge = (input: CleanupJudgeInput) => {
  const resolvedByRef = resolvedIndex(input.resolved);

  /** Its end date is before today in Miami. */
  const untilPassed = (line: CleanupLine): string | null => {
    const day = endDay(line);
    return day !== undefined && day < input.today ? `its end date ${day} passed` : null;
  };

  /**
   * The day review recorded the PR merged after the engine ingested the line. Only the
   * engine's own ingest time counts (its `created_at`, or its ingest-time filter's proof), never
   * when the line says it was said; without one, no rule.
   */
  const dayReviewSettled = (line: CleanupLine): string | null => {
    if (line.ingestedAt === undefined && line.ingestedBeforeMs === undefined) return null;
    const ref = pendingPrClaim(line);
    if (ref === null) return null;
    const fact = resolvedByRef.get(ref);
    const at = fact?.resolvedAt == null ? NaN : Date.parse(fact.resolvedAt);
    // Only a merge settles the claim: a closed PR can reopen, and "is unmerged" stays true then.
    if (fact === undefined || fact.kind !== "pr_merged" || !Number.isFinite(at)) return null;
    const settled = `${fact.repo}#${fact.number} merged ${fact.resolvedAt}`;
    if (line.ingestedAt !== undefined) {
      return line.ingestedAt < at
        ? `${settled}, after the line was ingested ${isoAt(line.ingestedAt)}`
        : null;
    }
    return line.ingestedBeforeMs !== undefined && line.ingestedBeforeMs <= at
      ? `${settled}; the engine's ingest-time filter shows the line was ingested before then`
      : null;
  };

  const evidence: Array<CleanupLine> = [...input.evidence];
  const known = new Set(evidence.map((line) => `${line.engine}\n${line.memory}\n${line.id}`));
  /** Adds lines a search round fetched, before any of them is judged. */
  const addEvidence = (lines: ReadonlyArray<CleanupLine>) => {
    for (const line of lines) {
      const key = `${line.engine}\n${line.memory}\n${line.id}`;
      if (known.has(key) || excludedFromCleanup(line.text)) continue;
      known.add(key);
      evidence.push(line);
    }
  };

  // Numbers alone never make a contradiction here: on Nico's real memory, long lines full of dates
  // and PR numbers "contradicted" any line sharing a few words, which blocked every expired line.
  const withoutNumbers = (text: string) => text.replace(/\p{N}+/gu, " ");

  const contradicted = (candidate: CleanupCandidate) =>
    evidence.some(
      (other) =>
        other.id !== candidate.line.id &&
        other.id !== candidate.kept?.id &&
        other.engine === candidate.line.engine &&
        other.memory === candidate.line.memory &&
        sameScopeHeader(other, candidate.line) &&
        !sameWording(claimText(other.text), claimText(candidate.line.text)) &&
        detectClaimRelationship(
          withoutNumbers(claimText(other.text)),
          withoutNumbers(claimText(candidate.line.text)),
        ) === "contradiction",
    );

  const allowed = (line: CleanupLine) => eligibleForCleanup(line) && !input.restored(line);

  /** A stale line by its own date or the day review, or null. */
  const stale = (line: CleanupLine): CleanupCandidate | null => {
    if (!allowed(line)) return null;
    const until = untilPassed(line);
    const review = until === null ? dayReviewSettled(line) : null;
    const candidate: CleanupCandidate | null =
      until !== null
        ? { line, reason: "until-passed", detail: until, kept: null }
        : review !== null
          ? { line, reason: "day-review", detail: review, kept: null }
          : null;
    return candidate === null || contradicted(candidate) ? null : candidate;
  };

  /** `line` as an exact copy of `kept`, which stays, or null. */
  const duplicateOf = (line: CleanupLine, kept: CleanupLine): CleanupCandidate | null => {
    if (!allowed(line) || !isExactDuplicate(line, kept)) return null;
    const candidate: CleanupCandidate = {
      line,
      reason: "duplicate",
      detail: "an exact copy of a line that stays",
      kept,
    };
    return contradicted(candidate) ? null : candidate;
  };

  /** A line found again on a search round, judged by the rule its claim was removed under. */
  const sameRule = (claim: CleanupCandidate, line: CleanupLine): CleanupCandidate | null => {
    if (line.engine !== claim.line.engine || line.memory !== claim.line.memory) return null;
    if (claim.kept !== null && line.id === claim.kept.id) return null;
    if (claim.reason === "duplicate")
      return claim.kept === null ? null : duplicateOf(line, claim.kept);
    const found = stale(line);
    return found?.reason === claim.reason ? found : null;
  };

  /**
   * `candidate` judged again on its line and kept copy as just read by id, against all evidence
   * gathered so far: the same rule must still hold, or null.
   */
  const recheck = (
    candidate: CleanupCandidate,
    line: CleanupLine,
    kept: CleanupLine | null,
  ): CleanupCandidate | null => {
    if (candidate.reason === "duplicate") return kept === null ? null : duplicateOf(line, kept);
    const found = stale(line);
    return found?.reason === candidate.reason ? found : null;
  };

  return { stale, duplicateOf, sameRule, addEvidence, recheck };
};

export interface DetectResult {
  /** Lines that passed the exclusions and name a work subject. */
  readonly eligible: ReadonlyArray<CleanupLine>;
  readonly candidates: ReadonlyArray<CleanupCandidate>;
}

/**
 * Which lines go. Excluded and ineligible lines are dropped first and never named, kept or counted.
 * Lines are compared only within one engine and memory: each engine keeps its own copy by design.
 */
export const detectCleanup = (
  input: Omit<CleanupJudgeInput, "evidence"> & {
    readonly lines: ReadonlyArray<CleanupLine>;
    /** Lines the owner restored, as evidence against a contradiction. */
    readonly restoredLines?: ReadonlyArray<CleanupLine>;
  },
): DetectResult => {
  const eligible = input.lines.filter(eligibleForCleanup);
  const judge = makeCleanupJudge({
    ...input,
    evidence: [...eligible, ...(input.restoredLines ?? [])],
  });
  const chosen = new Map<CleanupLine, CleanupCandidate>();
  for (const line of eligible) {
    const candidate = judge.stale(line);
    if (candidate !== null) chosen.set(line, candidate);
  }
  const groups = new Map<string, Array<CleanupLine>>();
  for (const line of eligible) {
    if (chosen.has(line) || input.restored(line) || !duplicable(line)) continue;
    const key = duplicateKey(line);
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const kept = group.reduce(keeperOf);
    for (const line of group) {
      if (line === kept) continue;
      const candidate = judge.duplicateOf(line, kept);
      if (candidate !== null) chosen.set(line, candidate);
    }
  }
  return { eligible, candidates: [...chosen.values()] };
};

export interface SemanticNearDuplicateCluster {
  readonly keeper: CleanupLine;
  readonly nearDuplicates: ReadonlyArray<{
    readonly line: CleanupLine;
    readonly similarity: number;
  }>;
}

const semanticTokens = (text: string): Set<string> => {
  const words = claimText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_/-]+/gu, " ")
    .split(/\s+/u)
    .filter((t) => t.length >= 3);
  return new Set(words);
};

const tokenJaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
};

/**
 * Groups non-exact paraphrase near-duplicates within the same engine, memory, scope, and expiry
 * (Jaccard >= 0.85, non-contradicting) for safe compaction/dream consolidation.
 */
export function findSemanticNearDuplicateClusters(
  lines: ReadonlyArray<CleanupLine>,
  options?: { readonly minJaccard?: number | undefined },
): ReadonlyArray<SemanticNearDuplicateCluster> {
  const minJaccard = options?.minJaccard ?? 0.85;
  const eligible = lines.filter((l) => eligibleForCleanup(l) && duplicable(l));
  const tokenMap = new Map<CleanupLine, Set<string>>();
  for (const line of eligible) {
    tokenMap.set(line, semanticTokens(line.text));
  }

  const visited = new Set<CleanupLine>();
  const clusters: SemanticNearDuplicateCluster[] = [];

  for (let i = 0; i < eligible.length; i += 1) {
    const seed = eligible[i]!;
    if (visited.has(seed)) continue;
    const seedTokens = tokenMap.get(seed)!;
    if (seedTokens.size < 4) continue;

    const members: Array<{ readonly line: CleanupLine; readonly similarity: number }> = [];
    for (let j = i + 1; j < eligible.length; j += 1) {
      const other = eligible[j]!;
      if (visited.has(other)) continue;
      if (other.engine !== seed.engine || other.memory !== seed.memory) continue;
      if (!sameScopeHeader(seed, other)) continue;
      if (effectiveExpiry(seed) !== effectiveExpiry(other)) continue;
      if (isExactDuplicate(seed, other)) continue;
      if (
        detectClaimRelationship(claimText(seed.text), claimText(other.text)) === "contradiction"
      ) {
        continue;
      }
      const sim = tokenJaccard(seedTokens, tokenMap.get(other)!);
      if (sim >= minJaccard) {
        members.push({ line: other, similarity: Number(sim.toFixed(3)) });
      }
    }

    if (members.length > 0) {
      visited.add(seed);
      for (const m of members) visited.add(m.line);
      const allLines = [seed, ...members.map((m) => m.line)];
      const keeper = allLines.reduce(keeperOf);
      const nearDuplicates = allLines
        .filter((l) => l !== keeper)
        .map((l) => ({
          line: l,
          similarity:
            l === seed
              ? (members[0]?.similarity ?? minJaccard)
              : (members.find((m) => m.line === l)?.similarity ?? minJaccard),
        }));
      clusters.push({ keeper, nearDuplicates });
    }
  }

  return clusters;
}
