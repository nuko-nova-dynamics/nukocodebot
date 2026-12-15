import { nukoOwner } from "../owner.ts";
import { isStatusLine, stripRecallMetaSuffix } from "./hygiene.ts";
import {
  type MemoryScope,
  parseScopedMemory,
  scopesEqualForRetire,
  stripMemoryEnvelope,
} from "./scope.ts";

const DATE_SUFFIX = /\s*\((?:true from|true since|no longer true since|learned) [^)]*\)$/u;
const UNTIL_SUFFIX = /\s*\(until\s+(\d{4}-\d{2}-\d{2})\)\.?\s*$/iu;
const CLAUSE_SPLIT = /(?:(?<=[.!?])(?:\s+|$)|[\n;]+|\s+\|\s+)/u;
const EDGE_PUNCT = /^['"‘“”([{]+|[.,;:!?'"‘“”)\]}…]+$/gu;

const PENDING_APPROVAL_OR_NEED_RE =
  /\b(?:waiting\s+(?:on|for)|still\s+waiting|awaiting\s+(?:approval|confirmation|payment|purchase|setup|deploy|deployment)|pending\s+(?:approval|confirmation|payment|purchase|setup|deploy|deployment)|needs?\s+(?:to\s+convince|approval|confirmation|a\s+(?:[\w-]+\s+)?card|to\s+be\s+(?:bought|purchased|set\s+up|enabled|configured|deployed))|proposed\b[^.!?\n]*\brequires?\b|planned\b[^.!?\n]*\bneeds?\b)/iu;

const EXCLUDED_CAPABILITY_RE =
  /\b(?:excludes?|will\s+not\s+(?:handle|include|run|support)|does\s+not\s+(?:handle|include|receive)|doesn't\s+(?:handle|include|receive)|sandbox[- ]only\b)/iu;

const COMPLETED_STATE_RE =
  /\b(?:(?:is|are|was|were|went|now)\s+(?:already\s+)?(?:live|up|running|operational|active|enabled|ready|set\s+up|configured|deployed|redeployed|working|paid|confirmed|approved|purchased|bought|completed|finished|merged|shipped)|(?:bought|purchased|paid|upgraded|confirmed|approved|deployed|redeployed|enabled|turned\s+on|set\s+up|configured|shipped|merged|launched|went\s+live|works?\s+from\s+start|now\s+work(?:s|ing)?))\b/iu;

// Clauses that are negated, conditional, hedged, future-only, or still pending cannot supersede an older pending state.
const NON_COMPLETED_CLAUSE_RE =
  /\b(?:if|when|whenever|unless|until|while|whether|in\s+case|would|could|should|might|may\s+(?:be|not|have|need|require|still)|maybe|probably|likely|perhaps|possibly|hopefully|think\s+so|seems?\s+to|appears?\s+to|plan(?:s|ned)?\s+to|will\s+(?:be|deploy|renew|need|use|not)|proposed|proposal|waiting\s+(?:on|for)|pending|no\s+longer|not\s+yet|not\s+been|not\s+(?:live|up|running|ready|deployed|redeployed|set\s+up|configured|purchased|bought|paid|approved|confirmed|enabled|merged|shipped|working)|(?:has|have|had|is|are|was|were|do|does|did|will|would)\s+not|isn't|aren't|wasn't|weren't|didn't|doesn't|don't|hasn't|haven't|hadn't|won't|failed\s+to|never|none|nothing|neither|cannot|can't|no\s+(?!(?:errors?|issues?|problems?|downtime|warnings?|failures?)\b)\w+)\b/iu;

const CONDITIONAL_CLAUSE_PREFIX =
  /^(?:if|when|whenever|unless|until|while|in\s+case|assuming|provided(?:\s+that)?|always|never|remember\s+to|make\s+sure|be\s+sure\s+to|check\s+(?:whether|if)|verify\s+(?:whether|if))\b/iu;

const CONDITIONAL_BEFORE_PENDING =
  /\b(?:if|when|whenever|unless|until|while|whether|in\s+case)\b[^.!?;]*$/iu;

type StateMilestone = "approval" | "purchase" | "live" | "ship";

const APPROVAL_MILESTONE_RE =
  /\b(?:approved|approval|confirmed|confirmation|convince|sign[- ]?off|signed\s+off|greenlit)\b/iu;
const PURCHASE_MILESTONE_RE =
  /\b(?:bought|purchased|purchase|paid|payment|upgraded|upgrade|a\s+(?:[\w-]+\s+)?card|subscribed)\b/iu;
const LIVE_MILESTONE_RE =
  /\b(?:set\s+up|(?:awaiting|pending|needs?)\s+setup|configured|deployed|redeployed|(?:is|are|was|were|went|now|not\s+yet|not|yet)\s+(?:already\s+)?(?:live(?!\s+ingest\b)|up|running|operational|active|enabled|ready|working)|(?:isn't|aren't|wasn't|weren't)\s+(?:yet\s+)?(?:live(?!\s+ingest\b)|up|running|operational|active|enabled|ready|working)|enabled|turned\s+on|operational|installed|launched|works?\s+from\s+start|now\s+work(?:s|ing)?|handles?|excludes?|sandbox[- ]only)\b/iu;
const SHIP_MILESTONE_RE =
  /\b(?:merged|shipped|published|completed|finished|resolved|closed|migrated|built)\b/iu;

const extractMilestones = (clause: string): ReadonlySet<StateMilestone> => {
  const milestones = new Set<StateMilestone>();
  if (APPROVAL_MILESTONE_RE.test(clause)) milestones.add("approval");
  if (PURCHASE_MILESTONE_RE.test(clause)) milestones.add("purchase");
  if (LIVE_MILESTONE_RE.test(clause)) milestones.add("live");
  if (SHIP_MILESTONE_RE.test(clause)) milestones.add("ship");
  return milestones;
};

const milestoneCovers = (completed: StateMilestone, pending: StateMilestone): boolean => {
  if (completed === pending) return true;
  // Downstream progress in the approval -> purchase -> live lifecycle resolves earlier gates,
  // but earlier gates (like approval) never resolve later ones (like purchase or live setup).
  if (pending === "approval") return completed === "purchase" || completed === "live";
  if (pending === "purchase") return completed === "live";
  return false;
};

const milestonesSupersede = (
  completed: ReadonlySet<StateMilestone>,
  pending: ReadonlySet<StateMilestone>,
): boolean => {
  if (completed.size === 0) return false;
  if (pending.size === 0) return true;
  for (const needed of pending) {
    let covered = false;
    for (const done of completed) {
      if (milestoneCovers(done, needed)) {
        covered = true;
        break;
      }
    }
    if (!covered) return false;
  }
  return true;
};

const QUALIFIER_GROUPS = [
  [
    "production",
    "prod",
    "staging",
    "stage",
    "dev",
    "development",
    "local",
    "qa",
    "canary",
    "sandbox",
    "preview",
  ],
  ["ios", "android", "web", "desktop", "macos", "linux", "windows"],
  ["personal", "work"],
];
const SCOPE_QUALIFIERS = new Set(QUALIFIER_GROUPS.flat());

const NON_ANCHOR_TOKENS = new Set([
  // Stopwords & filler
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "of",
  "to",
  "in",
  "at",
  "for",
  "by",
  "with",
  "from",
  "into",
  "onto",
  "on",
  "as",
  "that",
  "this",
  "it",
  "its",
  "still",
  "now",
  "currently",
  "also",
  "just",
  "already",
  "yet",
  "not",
  "no",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "hadn't",
  "doesn't",
  "don't",
  "didn't",
  "won't",
  "can't",
  "and",
  "or",
  "but",
  "which",
  "who",
  "that",
  "their",
  "our",
  "we",
  "he",
  "she",
  "they",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "can",
  "under",
  "over",
  "per",
  "about",
  "after",
  "before",
  "between",
  "during",
  "since",
  "until",
  "because",
  "so",
  "than",
  "more",
  "higher",
  "lower",
  "only",
  "own",
  "none",
  // State / transition verbs & generic workflow/actor words
  "live",
  "set",
  "up",
  "setup",
  "running",
  "run",
  "ready",
  "deployed",
  "deploy",
  "deployment",
  "redeployed",
  "redeploy",
  "built",
  "build",
  "bought",
  "buy",
  "purchased",
  "purchase",
  "paid",
  "pay",
  "upgraded",
  "upgrade",
  "confirmed",
  "confirm",
  "approved",
  "approve",
  "approval",
  "enabled",
  "enable",
  "configured",
  "configure",
  "active",
  "operational",
  "installed",
  "migrated",
  "completed",
  "finished",
  "merged",
  "shipped",
  "launched",
  "working",
  "work",
  "works",
  "waiting",
  "pending",
  "queued",
  "proposed",
  "planned",
  "plan",
  "excludes",
  "exclude",
  "excluded",
  "handle",
  "handles",
  "include",
  "includes",
  "included",
  "require",
  "requires",
  "required",
  "need",
  "needs",
  "needed",
  "convince",
  "justify",
  "increase",
  "cost",
  "costs",
  "usage",
  "billed",
  "annually",
  "annual",
  "monthly",
  "year",
  "month",
  "day",
  "days",
  "start",
  "finish",
  "earlier",
  "status",
  "stale",
  "correction",
  "said",
  "told",
  "says",
  "owns",
  "owner",
  "steers",
  "steer",
  "orchestrator",
  "worker",
  "bot",
  "agent",
  "thread",
  "assistant",
  "user",
  "team",
  "project",
  "server",
  "system",
  "service",
  "platform",
  "account",
  "church",
  "zone",
  "site",
  "container",
  "class",
  "classes",
  "test",
  "api",
  "apis",
  "app",
  "apps",
  "endpoint",
  "endpoints",
  "job",
  "jobs",
  "task",
  "tasks",
  "route",
  "routes",
  "module",
  "feature",
  "client",
  "backend",
  "frontend",
  "database",
  "db",
  "cluster",
  "node",
  "host",
  "instance",
  "environment",
  "env",
  "update",
  "updates",
  "change",
  "changes",
  "fix",
  "fixes",
  "release",
  "version",
  "pr",
  "issue",
  "ticket",
  "yes",
  "yep",
  "yeah",
  "done",
  "all",
  "ok",
  "okay",
  "sure",
  // Calendar / timezone words
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
  "january",
  "february",
  "march",
  "april",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "am",
  "pm",
  "et",
  "est",
  "edt",
  "utc",
  "gmt",
]);

const KEEP_TRAILING_S = new Set(["dns", "tls", "hls", "rtmps", "aws", "ios", "macos", "https"]);

const normalizeClauseBody = (text: string): string =>
  stripMemoryEnvelope(stripRecallMetaSuffix(text))
    .replace(DATE_SUFFIX, "")
    .replace(UNTIL_SUFFIX, "")
    .replace(/’/gu, "'")
    .trim();

const stripDiacritics = (value: string): string =>
  value.normalize("NFD").replace(/[\u0300-\u036f]/gu, "");

const stemAnchor = (token: string): string => {
  if (KEEP_TRAILING_S.has(token) || token.includes(".") || token.includes("-")) return token;
  if (token.length >= 5 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length >= 5 && token.endsWith("s") && !/(?:ss|us|is|os|as|es)$/u.test(token)) {
    return token.slice(0, -1);
  }
  return token;
};

const extractQualifiers = (text: string): ReadonlySet<string> => {
  const found = new Set<string>();
  for (const part of text.toLowerCase().split(/[\s/,:;()[\]{}]+/u)) {
    const clean = part.replace(EDGE_PUNCT, "");
    if (SCOPE_QUALIFIERS.has(clean)) found.add(clean);
  }
  return found;
};

const hasConflictingQualifier = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size === 0 || b.size === 0) return false;
  const onlyA = [...a].some((q) => !b.has(q));
  const onlyB = [...b].some((q) => !a.has(q));
  return onlyA && onlyB;
};

const extractDomainAnchors = (clause: string): ReadonlySet<string> => {
  const anchors = new Set<string>();
  // The owner's name, like "owner", says who and nothing about what.
  const ownerName = stripDiacritics(nukoOwner().name.toLowerCase());
  for (const rawPart of clause.split(/[\s/,:;()[\]{}]+/u)) {
    const clean = stripDiacritics(rawPart.toLowerCase())
      .replace(EDGE_PUNCT, "")
      .replace(/'s$/u, "");
    if (clean.length < 2) continue;
    if (/^[$€£]?\d+(?:[.,]\d+)?(?:%|gb|mb|kb|yr|mo|hr|ms|s)?$/u.test(clean)) continue;
    const stemmed = stemAnchor(clean);
    if (
      NON_ANCHOR_TOKENS.has(clean) ||
      NON_ANCHOR_TOKENS.has(stemmed) ||
      clean === ownerName ||
      SCOPE_QUALIFIERS.has(clean) ||
      SCOPE_QUALIFIERS.has(stemmed)
    ) {
      continue;
    }
    anchors.add(stemmed);
  }
  return anchors;
};

const isHostname = (token: string): boolean =>
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(token) && /[a-z]/u.test(token);

const anchorsMatch = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (isHostname(a) && isHostname(b)) {
    return a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
  }
  return false;
};

const sharedAnchorCount = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let count = 0;
  const matchedB = new Set<string>();
  for (const tokenA of a) {
    for (const tokenB of b) {
      if (matchedB.has(tokenB)) continue;
      if (anchorsMatch(tokenA, tokenB)) {
        count += 1;
        matchedB.add(tokenB);
        break;
      }
    }
  }
  return count;
};

const splitClauses = (body: string): ReadonlyArray<string> =>
  body
    .split(CLAUSE_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const hasAssertedPattern = (clause: string, pattern: RegExp): boolean => {
  const match = pattern.exec(clause);
  if (match === null) return false;
  return !CONDITIONAL_BEFORE_PENDING.test(clause.slice(0, match.index));
};

const isPendingClause = (clause: string): boolean => {
  if (clause.endsWith("?") || CONDITIONAL_CLAUSE_PREFIX.test(clause)) return false;
  return (
    isStatusLine(clause) ||
    hasAssertedPattern(clause, PENDING_APPROVAL_OR_NEED_RE) ||
    hasAssertedPattern(clause, EXCLUDED_CAPABILITY_RE)
  );
};

const isCompletedClause = (clause: string): boolean => {
  if (clause.endsWith("?") || CONDITIONAL_CLAUSE_PREFIX.test(clause)) return false;
  if (isPendingClause(clause) || NON_COMPLETED_CLAUSE_RE.test(clause)) return false;
  return COMPLETED_STATE_RE.test(clause);
};

const EXPLICIT_HASH_ID_RE = /(?:^|[\s([{/])#(\d+)\b/gu;
const EXPLICIT_PREFIXED_ID_RE = /\b(?:pr|issue|ticket|build|run|port)\s*#?(\d+)\b/giu;
const EXPLICIT_TRACKER_KEY_RE = /\b([A-Z]{2,8}-\d+)\b/gu;

const extractExplicitIds = (clause: string): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const match of clause.matchAll(EXPLICIT_HASH_ID_RE)) {
    if (match[1] !== undefined) ids.add(`#${match[1]}`);
  }
  for (const match of clause.matchAll(EXPLICIT_PREFIXED_ID_RE)) {
    if (match[1] !== undefined) ids.add(`#${match[1]}`);
  }
  for (const match of clause.matchAll(EXPLICIT_TRACKER_KEY_RE)) {
    if (match[1] !== undefined) ids.add(match[1].toLowerCase());
  }
  return ids;
};

const hasConflictingExplicitId = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size === 0 || b.size === 0) return false;
  const onlyA = [...a].some((id) => !b.has(id));
  const onlyB = [...b].some((id) => !a.has(id));
  return onlyA && onlyB;
};

interface AnalyzedCompletedClause {
  readonly anchors: ReadonlySet<string>;
  readonly qualifiers: ReadonlySet<string>;
  readonly milestones: ReadonlySet<StateMilestone>;
  readonly explicitIds: ReadonlySet<string>;
}

const analyzeCompletedClause = (clause: string): AnalyzedCompletedClause => ({
  anchors: extractDomainAnchors(clause),
  qualifiers: extractQualifiers(clause),
  milestones: extractMilestones(clause),
  explicitIds: extractExplicitIds(clause),
});

const singleSubjectAnchor = (anchors: ReadonlySet<string>): string | null => {
  if (anchors.size !== 1) return null;
  const sole = [...anchors][0];
  if (sole === undefined || sole.length < 4 || SCOPE_QUALIFIERS.has(sole)) return null;
  return sole;
};

/** True when `text` names at least one concrete domain subject beyond generic verbs/qualifiers. */
export function hasDomainSubject(text: string): boolean {
  const body = normalizeClauseBody(text);
  if (body === "") return false;
  return extractDomainAnchors(body).size > 0;
}

export function compareSubjects(
  a: string,
  b: string,
): "same" | "different" | "overlap" | "unknown" {
  if (!scopesEqualForRetire(parseScopedMemory(a).scope, parseScopedMemory(b).scope))
    return "different";
  const left = normalizeClauseBody(a);
  const right = normalizeClauseBody(b);
  if (hasConflictingExplicitId(extractExplicitIds(left), extractExplicitIds(right)))
    return "different";
  const qa = extractQualifiers(left);
  const qb = extractQualifiers(right);
  if (hasConflictingQualifier(qa, qb)) {
    const conflict = QUALIFIER_GROUPS.some(
      (group) =>
        group.some((q) => qa.has(q) && !qb.has(q)) && group.some((q) => qb.has(q) && !qa.has(q)),
    );
    return conflict ? "different" : "unknown";
  }
  const anchorsA = extractDomainAnchors(left);
  const anchorsB = extractDomainAnchors(right);
  const shared = sharedAnchorCount(anchorsA, anchorsB);
  if (
    shared >= 2 ||
    (shared === 1 &&
      (singleSubjectAnchor(anchorsA) !== null || singleSubjectAnchor(anchorsB) !== null))
  )
    return "same";
  return shared > 0 ? "overlap" : "unknown";
}

/** True when `text` contains a pending, uncompleted, waiting, or pre-enablement state claim. */
export function isPendingStateClaim(text: string): boolean {
  const body = normalizeClauseBody(text);
  if (body === "") return false;
  return splitClauses(body).some(isPendingClause);
}

/** True when `text` contains an affirmative completed, purchased, deployed, or live state claim. */
export function isCompletedStateClaim(text: string): boolean {
  const body = normalizeClauseBody(text);
  if (body === "") return false;
  return splitClauses(body).some(isCompletedClause);
}

const pendingClauseSupersededBy = (
  olderClause: string,
  newerCompleted: ReadonlyArray<AnalyzedCompletedClause>,
  olderCompleted: ReadonlyArray<AnalyzedCompletedClause>,
): boolean => {
  const olderAnchors = extractDomainAnchors(olderClause);
  if (olderAnchors.size === 0) return false;
  const olderQuals = extractQualifiers(olderClause);
  const olderMilestones = extractMilestones(olderClause);
  const olderExplicitIds = extractExplicitIds(olderClause);

  // Only completed clauses whose environment/platform qualifiers and explicit identifiers
  // (such as distinct pull request or issue numbers) agree with this pending clause AND whose
  // completed milestone supersedes this pending milestone may match.
  const compatibleNewer = newerCompleted.filter(
    (nc) =>
      !hasConflictingQualifier(nc.qualifiers, olderQuals) &&
      !hasConflictingExplicitId(nc.explicitIds, olderExplicitIds) &&
      milestonesSupersede(nc.milestones, olderMilestones),
  );
  if (compatibleNewer.length === 0) return false;

  // Do not mark an older memory superseded if it already asserts the same completed milestone
  // on the same subject and environment itself.
  const compatibleOlderCompleted = olderCompleted.filter(
    (oc) =>
      !hasConflictingQualifier(oc.qualifiers, olderQuals) &&
      !hasConflictingExplicitId(oc.explicitIds, olderExplicitIds) &&
      milestonesSupersede(oc.milestones, olderMilestones),
  );

  const soleOlder = singleSubjectAnchor(olderAnchors);
  if (soleOlder !== null) {
    const matched = compatibleNewer.some(
      (nc) => nc.anchors.size <= 3 && sharedAnchorCount(nc.anchors, olderAnchors) === 1,
    );
    if (!matched) return false;
    const alreadyCompletedInOlder = compatibleOlderCompleted.some(
      (oc) => oc.anchors.size <= 3 && sharedAnchorCount(oc.anchors, olderAnchors) === 1,
    );
    return !alreadyCompletedInOlder;
  }

  if (olderAnchors.size < 2) return false;

  // Union anchors across compatible completed clauses of the same report (e.g. two sentences
  // describing the same deploy on the same environment), excluding clauses from other
  // environments or unrelated milestones.
  const compatibleNewerAnchors = new Set<string>();
  for (const nc of compatibleNewer) {
    for (const anchor of nc.anchors) compatibleNewerAnchors.add(anchor);
  }
  if (sharedAnchorCount(compatibleNewerAnchors, olderAnchors) < 2) return false;

  const compatibleOlderAnchors = new Set<string>();
  for (const oc of compatibleOlderCompleted) {
    for (const anchor of oc.anchors) compatibleOlderAnchors.add(anchor);
  }
  if (
    compatibleOlderAnchors.size >= 2 &&
    sharedAnchorCount(compatibleNewerAnchors, compatibleOlderAnchors) >= 2 &&
    sharedAnchorCount(compatibleOlderAnchors, olderAnchors) >= 2
  ) {
    return false;
  }
  return true;
};

/**
 * True when a newer completed/active claim supersedes an older pending/uncompleted/excluded claim
 * on the same subject, compatible milestone, and compatible environment/scope within matching
 * clauses. Returns false for mixed notes that also carry unaffected non-pending facts so those
 * facts are not discarded (recall uses `resolveSupersededMemory` to trim only stale clauses).
 */
export function supersedesPendingState(
  newerText: string,
  olderText: string,
  options?: {
    readonly newerScope?: MemoryScope | undefined;
    readonly olderScope?: MemoryScope | undefined;
  },
): boolean {
  const newerScope = options?.newerScope ?? parseScopedMemory(newerText).scope;
  const olderScope = options?.olderScope ?? parseScopedMemory(olderText).scope;
  if (!scopesEqualForRetire(newerScope, olderScope)) return false;

  const newerBody = normalizeClauseBody(newerText);
  const olderBody = normalizeClauseBody(olderText);
  if (newerBody === "" || olderBody === "") return false;

  const newerCompleted = splitClauses(newerBody)
    .filter(isCompletedClause)
    .map(analyzeCompletedClause);
  if (newerCompleted.length === 0) return false;

  const olderClauses = splitClauses(olderBody);
  const olderPendingClauses = olderClauses.filter(isPendingClause);
  if (olderPendingClauses.length === 0) return false;

  const olderCompleted = olderClauses.filter(isCompletedClause).map(analyzeCompletedClause);
  const hasUnaffectedClause = olderClauses.some((clause) => !isPendingClause(clause));
  if (hasUnaffectedClause) return false;

  return olderPendingClauses.every((olderClause) =>
    pendingClauseSupersededBy(olderClause, newerCompleted, olderCompleted),
  );
}

export type SupersededResolution =
  | { readonly kind: "none" }
  | { readonly kind: "superseded" }
  | { readonly kind: "trimmed"; readonly text: string };

/**
 * Resolves how newer completed texts affect `olderText` during recall: `"superseded"` when every
 * clause is obsolete, `"trimmed"` when only resolved pending clause(s) are stripped from a mixed
 * note, or `"none"` otherwise.
 */
export function resolveSupersededMemory(
  olderText: string,
  newerTexts: ReadonlyArray<string>,
  options?: {
    readonly olderScope?: MemoryScope | undefined;
    readonly newerScopes?: ReadonlyArray<MemoryScope | undefined> | undefined;
  },
): SupersededResolution {
  if (newerTexts.length === 0) return { kind: "none" };
  const olderScope = options?.olderScope ?? parseScopedMemory(olderText).scope;
  const olderBody = normalizeClauseBody(olderText);
  if (olderBody === "") return { kind: "none" };

  const olderClauses = splitClauses(olderBody);
  if (!olderClauses.some(isPendingClause)) return { kind: "none" };

  const compatibleNewerCompletedSets: Array<ReadonlyArray<AnalyzedCompletedClause>> = [];
  for (let i = 0; i < newerTexts.length; i += 1) {
    const newerText = newerTexts[i]!;
    const newerScope = options?.newerScopes?.[i] ?? parseScopedMemory(newerText).scope;
    if (!scopesEqualForRetire(newerScope, olderScope)) continue;
    const newerBody = normalizeClauseBody(newerText);
    if (newerBody === "") continue;
    const completed = splitClauses(newerBody).filter(isCompletedClause).map(analyzeCompletedClause);
    if (completed.length > 0) compatibleNewerCompletedSets.push(completed);
  }
  if (compatibleNewerCompletedSets.length === 0) return { kind: "none" };

  const olderCompleted = olderClauses.filter(isCompletedClause).map(analyzeCompletedClause);
  const keptClauses: string[] = [];
  let supersededCount = 0;
  for (const clause of olderClauses) {
    if (
      isPendingClause(clause) &&
      compatibleNewerCompletedSets.some((newerSet) =>
        pendingClauseSupersededBy(clause, newerSet, olderCompleted),
      )
    ) {
      supersededCount += 1;
      continue;
    }
    keptClauses.push(clause);
  }
  if (supersededCount === 0) return { kind: "none" };
  if (keptClauses.length === 0) return { kind: "superseded" };

  // Reconstruct the surviving text preserving any leading [Scope]/[Source] envelope and trailing date suffix.
  const withoutMeta = stripRecallMetaSuffix(olderText);
  const dateSuffix = DATE_SUFFIX.exec(withoutMeta)?.[0] ?? "";
  const envelopeLength = withoutMeta.indexOf(stripMemoryEnvelope(withoutMeta));
  const envelopePrefix = envelopeLength > 0 ? withoutMeta.slice(0, envelopeLength) : "";
  return {
    kind: "trimmed",
    text: `${envelopePrefix}${keptClauses.join(" ")}${dateSuffix}`.trim(),
  };
}
