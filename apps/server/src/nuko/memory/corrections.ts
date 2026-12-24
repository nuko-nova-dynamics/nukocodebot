import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ownerWords } from "../owner.ts";
import { cachedServiceAccountMappings, type ServiceAccountMapping } from "../serviceAccounts.ts";
import {
  getAttachedMemoryControlSql,
  isMessageSuppressedByControlRules,
  listActiveControlRules,
  resetMemoryControlStoreForTest,
} from "./controlRules.ts";
import { type MemoryMatch, invalidateTurnRecallCache } from "./engines.ts";
import { nearDuplicate, stripRecallMetaSuffix } from "./hygiene.ts";
import { mirrorStructuredFactToKnowledge } from "./modalityRouter.ts";
import { resetMemoryProvenanceForTest } from "./provenance.ts";
import {
  accountsMatch,
  canonicalAccountName,
  extractAccountTokens,
  extractMachineMentions,
  extractNamedAccountMentions,
  extractPurposeCategories,
  extractServiceMentions,
  formatMemoryWithScope,
  inferNaturalScope,
  type MemoryScope,
  mergeRecoveredScope,
  normalizeMemoryScope,
  parseScopedMemory,
  scopesEqualForRetire,
  splitScopeList,
  stripMemoryEnvelope,
} from "./scope.ts";
import { holdsSecret } from "./secrets.ts";

export interface RecentRecalledMemory {
  readonly memory: "own" | "shared" | "archive";
  readonly text: string;
}

const MAX_RECENT_BOTS = 64;
const MAX_RECENT_PER_BOT = 24;
const recentRecalls = new Map<ThreadId, Array<RecentRecalledMemory>>();

/** Remembers recent non-stale recalled memories in RAM per Bot so an owner correction can match them immediately. */
export function recordRecentRecall(
  botThreadId: ThreadId,
  matches: ReadonlyArray<Pick<MemoryMatch, "memory" | "text" | "stale">>,
): void {
  const active = matches.filter((m) => m.stale === undefined && m.memory !== "archive");
  if (active.length === 0) return;
  let list = recentRecalls.get(botThreadId);
  if (list === undefined) {
    if (recentRecalls.size >= MAX_RECENT_BOTS) {
      const oldest = recentRecalls.keys().next().value;
      if (oldest !== undefined) recentRecalls.delete(oldest);
    }
    list = [];
    recentRecalls.set(botThreadId, list);
  }
  for (const item of active) {
    const existingIndex = list.findIndex(
      (entry) => entry.memory === item.memory && entry.text === item.text,
    );
    if (existingIndex !== -1) list.splice(existingIndex, 1);
    list.push({ memory: item.memory, text: item.text });
  }
  if (list.length > MAX_RECENT_PER_BOT) {
    list.splice(0, list.length - MAX_RECENT_PER_BOT);
  }
}

function getRecentRecalls(botThreadId: ThreadId): ReadonlyArray<RecentRecalledMemory> {
  return recentRecalls.get(botThreadId) ?? [];
}

export interface AutoRetiredMemory {
  readonly id: string;
  readonly memory: "own" | "shared";
  readonly text: string;
  readonly reason: string;
  readonly retiredAt: string;
}

const MAX_AUTO_RETIREMENTS_PER_BOT = 20;
const recentAutoRetirements = new Map<ThreadId, Array<AutoRetiredMemory>>();
let nextAutoRetirementSeq = 0;

function recordAutoRetirement(
  botThreadId: ThreadId,
  entry: Omit<AutoRetiredMemory, "id">,
): AutoRetiredMemory {
  let list = recentAutoRetirements.get(botThreadId);
  if (list === undefined) {
    if (recentAutoRetirements.size >= MAX_RECENT_BOTS) {
      const oldest = recentAutoRetirements.keys().next().value;
      if (oldest !== undefined) recentAutoRetirements.delete(oldest);
    }
    list = [];
    recentAutoRetirements.set(botThreadId, list);
  }
  nextAutoRetirementSeq += 1;
  const record: AutoRetiredMemory = { id: `auto-retire-${nextAutoRetirementSeq}`, ...entry };
  list.push(record);
  if (list.length > MAX_AUTO_RETIREMENTS_PER_BOT) {
    list.splice(0, list.length - MAX_AUTO_RETIREMENTS_PER_BOT);
  }
  return record;
}

/** Recent lines retired automatically by owner-correction reconciliation, so a Bot can inspect or restore them. */
export function getRecentAutoRetirements(botThreadId: ThreadId): ReadonlyArray<AutoRetiredMemory> {
  return recentAutoRetirements.get(botThreadId) ?? [];
}

/** Restores a line previously retired by automatic owner-correction back into its original memory bank. */
export const restoreAutoRetiredMemory = Effect.fn("NukoMemory.restoreAutoRetired")(
  function* (input: {
    readonly botThreadId: ThreadId;
    readonly retirementId: string;
    readonly memory: Pick<MemoryCorrectionTarget, "remember" | "share" | "recall">;
  }) {
    const list = recentAutoRetirements.get(input.botThreadId);
    if (list === undefined) return { restored: false as const };
    const idx = list.findIndex((entry) => entry.id === input.retirementId);
    if (idx === -1) return { restored: false as const };
    const target = list[idx]!;
    if (holdsSecret(target.text)) return { restored: false as const };
    const write =
      target.memory === "shared"
        ? input.memory.share(input.botThreadId, target.text)
        : input.memory.remember(input.botThreadId, target.text);
    const ok = yield* write.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!ok) return { restored: false as const };
    invalidateTurnRecallCache(input.botThreadId, target.memory);

    // Verify the restored line returns as current (not still ended) before clearing its undo record.
    const targetParsed = parseScopedMemory(target.text);
    const targetBody = stripMemoryEnvelope(stripRecallMetaSuffix(target.text));
    const recalled = yield* input.memory
      .recall(input.botThreadId, targetBody)
      .pipe(Effect.orElseSucceed(() => null));
    if (recalled === null) {
      return {
        restored: false as const,
        entry: target,
        reason: "Could not verify restored memory via recall.",
      };
    }
    const sameLine = (match: MemoryMatch): boolean => {
      if (match.memory !== target.memory) return false;
      const clean = stripRecallMetaSuffix(match.text);
      const matchScope = match.scope ?? parseScopedMemory(clean).scope;
      if (!scopesEqualForRetire(targetParsed.scope, matchScope)) return false;
      return nearDuplicate(stripMemoryEnvelope(clean), targetBody);
    };
    const hasCurrent = recalled.matches.some((m) => m.stale === undefined && sameLine(m));
    if (!hasCurrent) {
      return {
        restored: false as const,
        entry: target,
        reason: "Memory engine still does not recall the restored line as current.",
      };
    }

    list.splice(idx, 1);
    if (list.length === 0) recentAutoRetirements.delete(input.botThreadId);
    return { restored: true as const, entry: target };
  },
);

export function clearRecentRecallsForTest(): void {
  recentRecalls.clear();
  recentAutoRetirements.clear();
  seenCorrectionMessages.clear();
  pendingNarrowedWrites.clear();
  resetMemoryControlStoreForTest();
  resetMemoryProvenanceForTest();
}

export interface ParsedMemoryCorrection {
  /** Term/phrase the owner rejected (e.g. "ops", "ops@", "Fly.io"). */
  readonly rejected?: string | undefined;
  /** Replacement choice the owner named (e.g. "Ardia", "Railway"). */
  readonly replacement?: string | undefined;
  /** Narrowed scope the owner explicitly gave for the old rule/choice (when narrowing instead of pure retire). */
  readonly narrowScope?: MemoryScope | undefined;
  /** Scope inferred for the new corrected fact. */
  readonly replacementScope?: MemoryScope | undefined;
  /** Key topic terms for searching memory engines for contradicted lines. */
  readonly searchQueries: ReadonlyArray<string>;
  /** Concise replacement fact statement (without scope prefix yet) to save for future turns. */
  readonly correctedFact?: string | undefined;
  /** Short audit reason recorded when retiring contradicted lines. */
  readonly reason: string;
}

const normalizeTypography = (text: string): string =>
  text
    .replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/gu, '"')
    .replace(/[\u2010-\u2015]/gu, "-")
    .replace(/[ \t\u00A0]+/gu, " ");

const HYPOTHETICAL_RE =
  /\b(?:what\s+if|suppose|imagine|hypothetically|if\s+we\s+(?:ever|later|were\s+to|switch|move))\b/iu;
const QUESTION_LEAD_RE =
  /^(?:should|could|can|would|shall|do|does|did|is|are|will)\s+(?:we|i|you|it|this|that)\b/iu;
const ONE_OFF_OVERRIDE_RE =
  /\b(?:for\s+now|for\s+today|this\s+once|just\s+for\s+this\s+(?:one|test|check|run|task)|for\s+this\s+(?:one|single)\s+\w+|this\s+time\s+only|temporarily|only\s+for\s+this\s+(?:test|check|run|task|once))\b/iu;

const INLINE_CONTEXT_LINK = /\[([^\]]*)\]\(t3-context:\/\/[^)]+\)/gu;

/** Splits a message (including question-card answers `> quote\n\nreply`) into the owner's own words and quoted context. */
function splitOwnerMessage(raw: string): {
  readonly ownText: string;
  readonly quotedContext: string;
} {
  const normalized = normalizeTypography(raw);
  const quotedLines: string[] = [];
  const ownLines: string[] = [];
  for (const line of normalized.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(">")) {
      quotedLines.push(trimmed.replace(/^>+\s*/u, ""));
    } else if (trimmed !== "") {
      const extractedLinks: string[] = [];
      const cleaned = trimmed.replace(INLINE_CONTEXT_LINK, (_m, label: string) => {
        if (label.trim() !== "") extractedLinks.push(label.trim());
        return "";
      });
      if (extractedLinks.length > 0) quotedLines.push(...extractedLinks);
      if (cleaned.trim() !== "") ownLines.push(cleaned.trim());
    }
  }
  return {
    ownText: ownLines.join(" ").replace(/\s+/gu, " ").trim(),
    quotedContext: quotedLines.join(" ").replace(/\s+/gu, " ").trim(),
  };
}

const cleanPhrase = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .replace(/^[`"'([{]+|[`"')\]}.,;:!?]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length < 2 || cleaned.length > 80) return undefined;
  return cleaned;
};

const STOP_TARGETS = new Set([
  "it",
  "that",
  "this",
  "them",
  "one",
  "there",
  "here",
  "so",
  "now",
  "then",
  "me",
  "you",
  "we",
  "they",
  "something",
  "anything",
  "everything",
]);

const VAGUE_RETIRE_TARGETS = new Set([
  "manual",
  "continuous",
  "sync",
  "run",
  "running",
  "old",
  "new",
  "default",
  "current",
  "local",
  "remote",
  "once",
  "permanent",
  "separate",
  "separately",
  "background",
  "foreground",
  "job",
  "agent",
  "service",
  "script",
  "command",
  "tool",
  "mode",
  "form",
  "way",
  "setup",
  "config",
  "option",
  "setting",
  "status",
  "state",
  "log",
  "logs",
  "file",
  "files",
  "check",
  "task",
  "work",
  "action",
  "actions",
  "step",
  "steps",
  "process",
]);

const isVagueChoice = (value: string): boolean => {
  const tokens = value
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((t) => t !== "");
  return tokens.every((t) => VAGUE_RETIRE_TARGETS.has(t));
};

const validChoice = (value: string | undefined): string | undefined => {
  const cleaned = cleanPhrase(value);
  if (cleaned === undefined) return undefined;
  if (STOP_TARGETS.has(cleaned.toLowerCase())) return undefined;
  return cleaned;
};

function extractAccountHint(
  text: string,
  rejected: string | undefined,
  mappings: ReadonlyArray<ServiceAccountMapping>,
): string | undefined {
  const rejectedLower = rejected?.toLowerCase();
  const matchesRejectedToken = (candidate: string): boolean => {
    if (rejectedLower === undefined) return false;
    const stem = candidate.toLowerCase().replace(/@$/u, "");
    return stem.length >= 2 && rejectedLower.includes(stem);
  };
  const formatAccount = (found: string): string => canonicalAccountName(found, mappings);
  // Only skip rejected handle echoes on bare email/handle tokens; explicit named accounts like
  // "in the Acme account" stay intact even when the rejected handle shares the same stem ("acme@").
  for (const found of extractAccountTokens(text)) {
    if (!matchesRejectedToken(found)) return formatAccount(found);
  }
  for (const found of extractNamedAccountMentions(text, mappings)) {
    return formatAccount(found);
  }
  return undefined;
}

const TITLE_CASE_OVERRIDES: Record<string, string> = {
  clerk: "Clerk",
  google: "Google",
  youtube: "YouTube",
  gmail: "Gmail",
  github: "GitHub",
  gitlab: "GitLab",
  ardia: "Ardia",
  "fly.io": "Fly.io",
  railway: "Railway",
  vercel: "Vercel",
  sentry: "Sentry",
  stripe: "Stripe",
  posthog: "PostHog",
  resend: "Resend",
  supabase: "Supabase",
  cloudflare: "Cloudflare",
  aws: "AWS",
  gcp: "GCP",
};

const formatDisplayTerm = (term: string): string =>
  TITLE_CASE_OVERRIDES[term.toLowerCase()] ?? term;

const formatDisplayList = (terms: ReadonlyArray<string>): string | undefined =>
  terms.length === 0 ? undefined : terms.map(formatDisplayTerm).join(", ");

// Narrowing patterns: "<wrong> is only for <scope>" / "only use <wrong> for <scope>" / "<wrong> only applies to <scope>".
// Keep commas inside service lists ("Google, YouTube, and Gmail") while stopping at clause boundaries.
const CHOICE_EXPR = String.raw`[a-z0-9._@/-]{2,40}(?:\s+(?:chrome(?:\s+profile)?|profile|browser|account))?`;
const NARROW_BOUNDARY = String.raw`(?=(?:\s*(?:;|,\s*(?:for|not|but|use|open|switch)\b|\band\s+for\b|\bnot\b|\bbut\b|[.!?\n]|$)))`;
const NARROW_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(
    String.raw`(?:^|[\s,.;:!?("'-])(?<wrong>${CHOICE_EXPR})\s+(?:is|are)\s+only\s+(?:for|meant\s+for)\s+(?<scope>[^.;!?\n]{2,120}?)${NARROW_BOUNDARY}`,
    "iu",
  ),
  new RegExp(
    String.raw`\bonly\s+use\s+(?:the\s+)?(?<wrong>${CHOICE_EXPR})\s+for\s+(?<scope>[^.;!?\n]{2,120}?)${NARROW_BOUNDARY}`,
    "iu",
  ),
  new RegExp(
    String.raw`(?:^|[\s,.;:!?("'-])(?<wrong>${CHOICE_EXPR})\s+only\s+applies\s+to\s+(?<scope>[^.;!?\n]{2,120}?)${NARROW_BOUNDARY}`,
    "iu",
  ),
];

// Replacement / rejection patterns.
const WHY_USE_RE = new RegExp(
  String.raw`\bwhy\s+(?:use\s+)?(?:the\s+)?(?<wrong>${CHOICE_EXPR})\s*\?[^.!?\n]*?\b(?:uses?|try|open|switch\s+to|it(?:'s|\s+is)\s+in)\s+(?:the\s+)?(?<right>${CHOICE_EXPR})`,
  "iu",
);
const DONT_USE_REPLACE_RE = new RegExp(
  String.raw`\b(?:don't|do\s+not|never|stop)\s+(?:use|using|select|selecting|pick|picking)\s+(?:the\s+)?(?<wrong>${CHOICE_EXPR})(?=\s|[.,;:!?]|$)[^.!?\n]{0,80}?\b(?:use|try|open|switch\s+to)\s+(?:the\s+)?(?<right>${CHOICE_EXPR})`,
  "iu",
);
const NOT_WRONG_USE_RIGHT_RE = new RegExp(
  String.raw`\bnot\s+(?:the\s+)?(?<wrong>${CHOICE_EXPR})\s*(?:,|;|-|\s)\s*(?:use|open|switch\s+to)\s+(?:the\s+)?(?<right>${CHOICE_EXPR})`,
  "iu",
);
const USE_RIGHT_NOT_WRONG_RE = new RegExp(
  String.raw`\b(?:use|open|deploy\s+to|switch\s+to)\s+(?:the\s+)?(?<right>${CHOICE_EXPR})\s*(?:,?\s*(?:instead\s+of|rather\s+than|,\s*not|not))\s+(?:the\s+)?(?<wrong>${CHOICE_EXPR})`,
  "iu",
);
const SWITCHED_FROM_TO_RE =
  /\b(?:we\s+)?(?:switched|moved|migrated|changed)\s+(?:[\w\s]{0,30}?\s+)?from\s+(?<wrong>[a-z0-9._@/-]{2,40})\s+to\s+(?<right>[a-z0-9._@/-]{2,40})/iu;
const FOR_SERVICE_USE_RE = new RegExp(
  String.raw`\bfor\s+(?<target>[a-z0-9._\s/-]{2,40}?)\s*(?:,|;|:)?\s*(?:use|open)\s+(?:the\s+)?(?<right>${CHOICE_EXPR})`,
  "iu",
);
const RETIRE_ONLY_RE = new RegExp(
  String.raw`\b(?:we\s+(?:don't|do\s+not|no\s+longer)\s+use|(?:stop|quit)\s+using|(?:don't|do\s+not|never)\s+use)\s+(?:the\s+)?(?<wrong>${CHOICE_EXPR})(?:\s+(?:anymore|for\s+everything|for\s+all\s+browser\s+\w+|for\s+(?<target>[a-z0-9._/-]{2,30})))`,
  "iu",
);

const clipReason = (text: string): string => {
  const single = text.replace(/\s+/gu, " ").trim();
  return single.length <= 240 ? single : `${single.slice(0, 239)}…`;
};

/**
 * Parses an affirmative, durable owner correction message (including question-card replies).
 * Returns null for ordinary messages, questions, one-off overrides, hypotheticals, or secrets.
 */
export function parseMemoryCorrection(
  messageText: string,
  priorBotReply?: string | undefined,
  mappings: ReadonlyArray<ServiceAccountMapping> = cachedServiceAccountMappings(),
): ParsedMemoryCorrection | null {
  if (messageText.trim() === "" || holdsSecret(messageText)) return null;
  const { ownText, quotedContext } = splitOwnerMessage(messageText);
  if (
    ownText === "" ||
    HYPOTHETICAL_RE.test(ownText) ||
    ONE_OFF_OVERRIDE_RE.test(ownText) ||
    /\?$/u.test(ownText) ||
    QUESTION_LEAD_RE.test(ownText)
  ) {
    return null;
  }

  let rejected: string | undefined;
  let replacement: string | undefined;
  let narrowScope: MemoryScope | undefined;
  let explicitTarget: string | undefined;

  for (const pattern of NARROW_PATTERNS) {
    const m = pattern.exec(ownText);
    if (m !== null) {
      rejected = validChoice(m.groups?.wrong);
      const scopeClause = cleanPhrase(m.groups?.scope);
      if (scopeClause !== undefined) {
        const narrowServices = extractServiceMentions(scopeClause, mappings);
        const narrowAccount = extractAccountHint(scopeClause, undefined, mappings);
        const narrowMachines = extractMachineMentions(`${scopeClause} ${quotedContext}`, mappings);
        narrowScope = normalizeMemoryScope({
          service: formatDisplayList(narrowServices) ?? scopeClause,
          account: narrowAccount,
          machine: formatDisplayList(narrowMachines),
        });
      }
      break;
    }
  }

  for (const pattern of [
    WHY_USE_RE,
    DONT_USE_REPLACE_RE,
    NOT_WRONG_USE_RIGHT_RE,
    USE_RIGHT_NOT_WRONG_RE,
    SWITCHED_FROM_TO_RE,
  ]) {
    const m = pattern.exec(ownText);
    if (m !== null) {
      rejected ??= validChoice(m.groups?.wrong);
      replacement ??= validChoice(m.groups?.right);
      break;
    }
  }

  if (replacement === undefined) {
    const forUse = FOR_SERVICE_USE_RE.exec(ownText);
    if (forUse !== null && rejected !== undefined) {
      replacement = validChoice(forUse.groups?.right);
      explicitTarget = cleanPhrase(forUse.groups?.target);
    }
  }

  if (rejected === undefined && replacement === undefined) {
    const retireOnly = RETIRE_ONLY_RE.exec(ownText);
    if (retireOnly !== null) {
      rejected = validChoice(retireOnly.groups?.wrong);
      explicitTarget = cleanPhrase(retireOnly.groups?.target);
    }
  }

  if (rejected === undefined) return null;
  if (replacement !== undefined && rejected.toLowerCase() === replacement.toLowerCase()) {
    return null;
  }
  // Never auto-retire based on a vague mode/status word (e.g. "manual" -> "continuous").
  // When unsure, keep existing rules intact and only save a concrete new fact beside them.
  const retireTarget = isVagueChoice(rejected) ? undefined : rejected;
  const concreteReplacement =
    replacement !== undefined && !isVagueChoice(replacement) ? replacement : undefined;
  if (retireTarget === undefined && concreteReplacement === undefined) return null;
  if (retireTarget === undefined) narrowScope = undefined;

  // Infer scope for the replacement fact from the owner's words first, then quoted card / prior Bot reply.
  const narrowServiceSet = new Set(
    narrowScope?.service === undefined ? [] : splitScopeList(narrowScope.service),
  );
  const contextText = [quotedContext, priorBotReply ?? ""].filter((s) => s !== "").join(" ");
  const ownServices = extractServiceMentions(explicitTarget ?? ownText, mappings).filter(
    (s) => !narrowServiceSet.has(s),
  );
  const contextServices =
    ownServices.length > 0
      ? ownServices
      : extractServiceMentions(contextText, mappings).filter((s) => !narrowServiceSet.has(s));

  const ownAccount = extractAccountHint(ownText, retireTarget ?? rejected, mappings);
  const machines = extractMachineMentions(`${ownText} ${contextText}`, mappings);
  const purposes = extractPurposeCategories(`${ownText} ${contextText}`);

  // Always retain the correction's scope (even on retire-only messages like "Don't use ops@ for Clerk")
  // so scope-disjoint memories (e.g. Gmail-only rules) are never retired.
  const replacementScope = normalizeMemoryScope({
    service: formatDisplayList(contextServices),
    account: ownAccount,
    machine: formatDisplayList(machines),
    purpose: purposes.length === 1 ? purposes[0] : undefined,
  });

  let correctedFact: string | undefined;
  if (concreteReplacement !== undefined) {
    const displayReplacement = formatDisplayTerm(concreteReplacement);
    const serviceLabel = replacementScope?.service;
    const accountLabel = replacementScope?.account;
    const machineLabel = replacementScope?.machine;
    if (serviceLabel !== undefined) {
      const accountSuffix = accountLabel === undefined ? "" : ` (${accountLabel} account)`;
      const machineSuffix = machineLabel === undefined ? "" : ` on the ${machineLabel}`;
      correctedFact =
        retireTarget === undefined
          ? `For ${serviceLabel}${accountSuffix}${machineSuffix}, use ${displayReplacement}.`
          : `For ${serviceLabel}${accountSuffix}${machineSuffix}, use ${displayReplacement}, not ${retireTarget}.`;
    } else {
      correctedFact =
        retireTarget === undefined
          ? `Use ${displayReplacement}.`
          : `Use ${displayReplacement} instead of ${retireTarget}.`;
    }
  }

  const queries = new Set<string>();
  if (retireTarget !== undefined) {
    queries.add(retireTarget);
    if (contextServices.length > 0) {
      queries.add(`${retireTarget} ${contextServices.join(" ")}`);
    }
    if (machines.length > 0) {
      queries.add(`${retireTarget} ${machines.join(" ")}`);
    }
  }

  return {
    ...(retireTarget === undefined ? {} : { rejected: retireTarget }),
    ...(concreteReplacement === undefined ? {} : { replacement: concreteReplacement }),
    ...(narrowScope === undefined ? {} : { narrowScope }),
    ...(replacementScope === undefined ? {} : { replacementScope }),
    searchQueries: [...queries],
    ...(correctedFact === undefined ? {} : { correctedFact }),
    reason: `Owner correction: ${clipReason(ownText)}`,
  };
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const GENERIC_CHOICE_WORDS = new Set(["the", "profile", "browser", "account"]);

const matchesChoiceToken = (text: string, token: string): boolean => {
  const stem = token.replace(/@$/u, "");
  if (stem.length < 2) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(stem)}(?:(?![\\p{L}\\p{N}])|@)`, "iu").test(
    text,
  );
};

/**
 * Matches a choice phrase inside a memory line using token boundaries. Multi-word profile names
 * like `"ops@ Chrome"` must appear contiguously (`ops@ Chrome`), never scattered across clauses.
 */
function mentionsChoice(text: string, choice: string): boolean {
  const clean = choice.trim().toLowerCase();
  if (clean.length < 2) return false;
  const tokens = clean.split(/\s+/u).filter((t) => t !== "" && !GENERIC_CHOICE_WORDS.has(t));
  if (tokens.length <= 1) return matchesChoiceToken(text, tokens[0] ?? clean);
  const parts = tokens.map((token) => {
    const stem = token.replace(/@$/u, "");
    return token.endsWith("@")
      ? `${escapeRegExp(stem)}@(?:[a-z0-9.-]+\\.[a-z]{2,})?`
      : escapeRegExp(stem);
  });
  return new RegExp(`(?<![\\p{L}\\p{N}])${parts.join("\\s+")}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

const scopesDisjoint = (
  memScope: MemoryScope | undefined,
  corrScope: MemoryScope | undefined,
): boolean => {
  if (memScope === undefined || corrScope === undefined) return false;
  if (memScope.service !== undefined && corrScope.service !== undefined) {
    const memServices = splitScopeList(memScope.service);
    const corrServices = splitScopeList(corrScope.service);
    if (
      memServices.length > 0 &&
      corrServices.length > 0 &&
      !corrServices.some((cs) =>
        memServices.some((ms) => ms === cs || ms.includes(cs) || cs.includes(ms)),
      )
    ) {
      return true;
    }
  }
  if (
    memScope.account !== undefined &&
    corrScope.account !== undefined &&
    !accountsMatch(memScope.account, corrScope.account)
  ) {
    return true;
  }
  if (memScope.machine !== undefined && corrScope.machine !== undefined) {
    const memMachines = splitScopeList(memScope.machine);
    const corrMachines = splitScopeList(corrScope.machine);
    if (
      memMachines.length > 0 &&
      corrMachines.length > 0 &&
      !corrMachines.some((cm) => memMachines.includes(cm))
    ) {
      return true;
    }
  }
  if (memScope.purpose !== undefined && corrScope.purpose !== undefined) {
    const memPurposes = extractPurposeCategories(memScope.purpose);
    const corrPurposes = extractPurposeCategories(corrScope.purpose);
    if (
      memPurposes.length > 0 &&
      corrPurposes.length > 0 &&
      !corrPurposes.some((cp) => memPurposes.includes(cp))
    ) {
      return true;
    }
  }
  return false;
};

/**
 * True when an active memory contradicts `correction` within the same scope (honoring structured
 * and prose service/account/machine/purpose restrictions).
 */
export function memoryContradictsCorrection(
  memoryText: string,
  correction: ParsedMemoryCorrection,
): boolean {
  if (correction.rejected === undefined) return false;
  const parsed = parseScopedMemory(memoryText);
  const body = stripMemoryEnvelope(memoryText);
  if (!mentionsChoice(body, correction.rejected)) return false;

  // Do not retire a line that already states the corrected replacement, is a standing prohibition
  // ("Do not run ...", "Never run ..."), or explicitly negates the rejected choice.
  if (correction.replacement !== undefined && mentionsChoice(body, correction.replacement)) {
    return false;
  }
  if (
    /^(?:(?:on|for|in)\s+[^,.;:\n]{1,60},\s*)?(?:do\s+not|don't|never|avoid|must\s+not|should\s+not)\b/iu.test(
      body,
    )
  ) {
    return false;
  }
  const rejectedStem = correction.rejected.split(/\s+/u)[0]?.replace(/@$/u, "") ?? "";
  if (
    rejectedStem !== "" &&
    (new RegExp(
      `\\b(?:is\\s+not\\s+signed\\s+in|not\\s+(?:signed\\s+in|for)|(?:never|do\\s+not|don't|must\\s+not|should\\s+not|avoid|stop)\\s+(?:use|using|run|running|call|calling|start|starting|select|selecting|execute|executing|invoke|invoking|submit|submitting))\\b.{0,120}${escapeRegExp(rejectedStem)}`,
      "iu",
    ).test(body) ||
      new RegExp(
        `${escapeRegExp(rejectedStem)}@?\\b.{0,30}\\b(?:is\\s+not\\s+signed\\s+in|not\\s+signed\\s+in)\\b`,
        "iu",
      ).test(body))
  ) {
    return false;
  }

  const effectiveScope = parsed.scope ?? inferNaturalScope(body);

  // If the memory is ALREADY narrowed to the exact narrowScope the owner just stated, do not re-retire it.
  if (effectiveScope?.service !== undefined && correction.narrowScope?.service !== undefined) {
    const memServices = splitScopeList(effectiveScope.service);
    const narrowServices = splitScopeList(correction.narrowScope.service);
    if (
      memServices.length > 0 &&
      memServices.every((ms) => narrowServices.includes(ms)) &&
      narrowServices.every((ns) => memServices.includes(ns))
    ) {
      return false;
    }
  }

  // Honor explicit/prose service, account, machine, and purpose boundaries: a scoped rule for a
  // different service/account/machine/purpose does not conflict with this correction.
  if (scopesDisjoint(effectiveScope, correction.replacementScope)) {
    return false;
  }
  // When narrowing without a replacement service, still leave rules scoped to other accounts/machines alone.
  if (
    correction.replacementScope === undefined &&
    correction.narrowScope !== undefined &&
    effectiveScope !== undefined
  ) {
    if (
      effectiveScope.account !== undefined &&
      correction.narrowScope.account !== undefined &&
      !accountsMatch(effectiveScope.account, correction.narrowScope.account)
    ) {
      return false;
    }
    if (effectiveScope.machine !== undefined && correction.narrowScope.machine !== undefined) {
      const memM = splitScopeList(effectiveScope.machine);
      const narrowM = splitScopeList(correction.narrowScope.machine);
      if (memM.length > 0 && narrowM.length > 0 && !narrowM.some((m) => memM.includes(m))) {
        return false;
      }
    }
  }

  return true;
}

export interface MemoryCorrectionTarget {
  readonly recall: (
    caller: ThreadId,
    query: string,
    otherBot?: ThreadId,
    options?: { readonly includeControlSuppressed?: boolean | undefined },
  ) => Effect.Effect<
    {
      readonly matches: ReadonlyArray<MemoryMatch>;
      readonly unavailable?: ReadonlyArray<string> | undefined;
    },
    Error
  >;
  readonly forget: (
    caller: ThreadId,
    text: string,
    reason: string,
  ) => Effect.Effect<
    {
      readonly forgotten: ReadonlyArray<{
        readonly memory?: "own" | "shared" | undefined;
        readonly text: string;
      }>;
      readonly unavailable?: ReadonlyArray<string> | undefined;
    },
    Error
  >;
  readonly remember: (caller: ThreadId, text: string) => Effect.Effect<unknown, Error>;
  readonly share: (caller: ThreadId, text: string) => Effect.Effect<unknown, Error>;
}

export interface MemoryCorrectionReceipt {
  readonly applied: boolean;
  readonly retired: ReadonlyArray<string>;
  readonly narrowed: ReadonlyArray<string>;
  readonly saved: ReadonlyArray<string>;
}

const EMPTY_RECEIPT: MemoryCorrectionReceipt = {
  applied: false,
  retired: [],
  narrowed: [],
  saved: [],
};

const MAX_SEEN_CORRECTIONS = 500;
const seenCorrectionMessages = new Set<string>();
// Tracks narrowed saves that failed after retirement so a replay of the same messageId retries them.
const pendingNarrowedWrites = new Map<
  string,
  Array<{ readonly memory: "own" | "shared"; readonly text: string }>
>();

/**
 * Feeds an owner correction back into the existing memory engines without waiting for the Bot to
 * call `t3_bot_forget`: retires contradicted memories, narrows blanket rules back into their
 * original bank when the owner gave their real scope, and saves the corrected scoped fact.
 */
export const reconcileOwnerMemoryCorrection = Effect.fn("NukoMemory.reconcileOwnerCorrection")(
  function* (input: {
    readonly botThreadId: ThreadId;
    readonly messageText: string;
    readonly messageId?: string | undefined;
    readonly priorBotReply?: string | undefined;
    readonly memory: MemoryCorrectionTarget;
    readonly mappings?: ReadonlyArray<ServiceAccountMapping> | undefined;
  }) {
    const dedupeKey =
      input.messageId === undefined ? undefined : `${input.botThreadId}:${input.messageId}`;
    if (dedupeKey !== undefined && seenCorrectionMessages.has(dedupeKey)) return EMPTY_RECEIPT;

    let hadFailure = false;
    const retired: string[] = [];
    const narrowed: string[] = [];
    const saved: string[] = [];
    const writtenNarrowedKeys = new Set<string>();
    let touchedShared = false;
    const stillPendingNarrowed: Array<{
      readonly memory: "own" | "shared";
      readonly text: string;
    }> = [];

    // Drain any narrowed writes that failed after retirement on an earlier turn for this Bot,
    // regardless of whether the same messageId is replayed or a new message arrives later.
    const priorPending = pendingNarrowedWrites.get(input.botThreadId) ?? [];
    for (const item of priorPending) {
      const writeNarrowed =
        item.memory === "shared"
          ? input.memory.share(input.botThreadId, item.text)
          : input.memory.remember(input.botThreadId, item.text);
      const ok = yield* writeNarrowed.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => {
          hadFailure = true;
          return false;
        }),
      );
      if (ok) {
        if (item.memory === "shared") touchedShared = true;
        writtenNarrowedKeys.add(`${item.memory}\0${item.text}`);
        narrowed.push(item.text);
      } else {
        stillPendingNarrowed.push(item);
      }
    }

    const correction = parseMemoryCorrection(
      input.messageText,
      input.priorBotReply,
      input.mappings,
    );
    if (correction === null) {
      if (stillPendingNarrowed.length > 0) {
        pendingNarrowedWrites.set(input.botThreadId, stillPendingNarrowed);
      } else {
        pendingNarrowedWrites.delete(input.botThreadId);
      }
      if (narrowed.length > 0) {
        invalidateTurnRecallCache(input.botThreadId, touchedShared ? "both" : "own");
      }
      return { applied: narrowed.length > 0, retired, narrowed, saved };
    }

    // Collect active candidates from recent in-memory recalls + live search on the existing engines.
    const candidates = new Map<
      string,
      { readonly memory: "own" | "shared"; readonly text: string }
    >();
    for (const recent of getRecentRecalls(input.botThreadId)) {
      if (recent.memory === "archive") continue;
      candidates.set(`${recent.memory}\0${recent.text}`, {
        memory: recent.memory,
        text: recent.text,
      });
    }
    for (const query of correction.searchQueries.slice(0, 2)) {
      const recalled = yield* input.memory
        .recall(input.botThreadId, query, undefined, { includeControlSuppressed: true })
        .pipe(
          Effect.orElseSucceed(() => {
            hadFailure = true;
            return { matches: [] as ReadonlyArray<MemoryMatch>, unavailable: ["recall"] };
          }),
        );
      if ((recalled.unavailable?.length ?? 0) > 0) hadFailure = true;
      for (const match of recalled.matches) {
        if (match.stale !== undefined || match.memory === "archive") continue;
        candidates.set(`${match.memory}\0${match.text}`, {
          memory: match.memory,
          text: match.text,
        });
      }
    }

    const activeCandidates = [...candidates.values()];
    const contradicted = activeCandidates.filter((candidate) =>
      memoryContradictsCorrection(candidate.text, correction),
    );
    const alreadyHeld = (memory: "own" | "shared", text: string): boolean =>
      activeCandidates.some((c) => c.memory === memory && nearDuplicate(c.text, text));

    // Deduplicate contradicted lines by text: `BotMemory.recall` deduplicates across own+shared,
    // while `BotMemory.forget` retires in every bank that holds a copy and reports which banks matched.
    const uniqueContradicted = new Map<
      string,
      { readonly memory: "own" | "shared"; readonly text: string }
    >();
    for (const candidate of contradicted) {
      if (!uniqueContradicted.has(candidate.text))
        uniqueContradicted.set(candidate.text, candidate);
    }

    for (const candidate of uniqueContradicted.values()) {
      const candidateScope =
        parseScopedMemory(candidate.text).scope ??
        inferNaturalScope(stripMemoryEnvelope(candidate.text));
      const forgetResult = yield* input.memory
        .forget(input.botThreadId, candidate.text, correction.reason)
        .pipe(
          Effect.orElseSucceed(() => {
            hadFailure = true;
            return {
              forgotten: [] as ReadonlyArray<{
                readonly memory?: "own" | "shared" | undefined;
                readonly text: string;
              }>,
              unavailable: ["forget"],
            };
          }),
        );
      if ((forgetResult.unavailable?.length ?? 0) > 0) hadFailure = true;
      if (forgetResult.forgotten.length > 0) {
        const retiredAt = DateTime.formatIso(yield* DateTime.now);
        const retiredBanks = new Set<"own" | "shared">();
        const recordedKeys = new Set<string>();
        const candidateMeta = parseScopedMemory(candidate.text);
        for (const item of forgetResult.forgotten) {
          const bank = item.memory ?? candidate.memory;
          const recordedText = mergeRecoveredScope(item.text, {
            scope: candidateMeta.scope,
            source: candidateMeta.source,
          }).text;
          retired.push(item.text);
          retiredBanks.add(bank);
          const recKey = `${bank}\0${recordedText}`;
          if (!recordedKeys.has(recKey)) {
            recordedKeys.add(recKey);
            recordAutoRetirement(input.botThreadId, {
              memory: bank,
              text: recordedText,
              reason: correction.reason,
              retiredAt,
            });
          }
        }
        if (retiredBanks.has("shared")) touchedShared = true;
        // Only narrow an unscoped blanket rule; a rule that already named a wrong service
        // (e.g. a Clerk-specific ops@ rule) is retired, never re-saved under a Google scope.
        if (correction.narrowScope !== undefined && candidateScope?.service === undefined) {
          const cleanBody = stripMemoryEnvelope(candidate.text);
          const mergedNarrowScope = normalizeMemoryScope({
            ...candidateScope,
            ...correction.narrowScope,
          });
          const narrowedText = formatMemoryWithScope(cleanBody, {
            scope: mergedNarrowScope,
            source: ownerWords().name,
          });
          for (const bank of retiredBanks) {
            const pendingKey = `${bank}\0${narrowedText}`;
            if (
              !holdsSecret(narrowedText) &&
              !writtenNarrowedKeys.has(pendingKey) &&
              !stillPendingNarrowed.some((p) => `${p.memory}\0${p.text}` === pendingKey) &&
              !alreadyHeld(bank, narrowedText)
            ) {
              const writeNarrowed =
                bank === "shared"
                  ? input.memory.share(input.botThreadId, narrowedText)
                  : input.memory.remember(input.botThreadId, narrowedText);
              const ok = yield* writeNarrowed.pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => {
                  hadFailure = true;
                  return false;
                }),
              );
              if (ok) {
                writtenNarrowedKeys.add(pendingKey);
                narrowed.push(narrowedText);
              } else {
                stillPendingNarrowed.push({ memory: bank, text: narrowedText });
              }
            }
          }
        }
      }
    }

    if (stillPendingNarrowed.length > 0) {
      if (pendingNarrowedWrites.size >= MAX_SEEN_CORRECTIONS) {
        const oldest = pendingNarrowedWrites.keys().next().value;
        if (oldest !== undefined) pendingNarrowedWrites.delete(oldest);
      }
      pendingNarrowedWrites.set(input.botThreadId, stillPendingNarrowed);
    } else {
      pendingNarrowedWrites.delete(input.botThreadId);
    }

    if (correction.correctedFact !== undefined) {
      // If the owner did not repeat the machine name, inherit it when contradicted lines unanimously name one.
      let replacementScope = correction.replacementScope;
      if (replacementScope?.machine === undefined && contradicted.length > 0) {
        const inheritedMachines = new Set(
          contradicted.flatMap((c) => extractMachineMentions(c.text, input.mappings)),
        );
        if (inheritedMachines.size === 1) {
          const [onlyMachine] = inheritedMachines;
          replacementScope = normalizeMemoryScope({
            ...replacementScope,
            machine: formatDisplayTerm(onlyMachine!),
          });
        }
      }
      const scopedFact = formatMemoryWithScope(correction.correctedFact, {
        scope: replacementScope,
        source: ownerWords().name,
      });
      if (!holdsSecret(scopedFact)) {
        const held = alreadyHeld("own", scopedFact);
        const ok =
          held ||
          (yield* input.memory.remember(input.botThreadId, scopedFact).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => {
              hadFailure = true;
              return false;
            }),
          ));
        if (ok) {
          if (!held) saved.push(scopedFact);
          const attachedSql = getAttachedMemoryControlSql();
          if (
            attachedSql !== undefined &&
            !isMessageSuppressedByControlRules(
              listActiveControlRules(input.botThreadId),
              input.messageId,
              scopedFact,
              replacementScope,
            )
          ) {
            yield* mirrorStructuredFactToKnowledge(attachedSql, {
              botThreadId: input.botThreadId,
              memory: "own",
              text: scopedFact,
              evidenceRef:
                input.messageId !== undefined
                  ? `owner-correction:${input.messageId}`
                  : "owner-correction",
              isOwnerCorrection: true,
              originClass: "owner",
              sessionKind: "interactive",
            }).pipe(Effect.ignoreCause({ log: true }));
          }
        }
      }
    }

    if (retired.length > 0 || narrowed.length > 0 || saved.length > 0) {
      invalidateTurnRecallCache(input.botThreadId, touchedShared ? "both" : "own");
      // Drop retired items from the recent-recall buffer immediately.
      const list = recentRecalls.get(input.botThreadId);
      if (list !== undefined) {
        const remaining = list.filter(
          (entry) => !memoryContradictsCorrection(entry.text, correction),
        );
        recentRecalls.set(input.botThreadId, remaining);
      }
    }

    // Mark the message handled only when every engine step succeeded so transient failures can retry.
    if (dedupeKey !== undefined && !hadFailure) {
      if (seenCorrectionMessages.size >= MAX_SEEN_CORRECTIONS) {
        const oldest = seenCorrectionMessages.values().next().value;
        if (oldest !== undefined) seenCorrectionMessages.delete(oldest);
      }
      seenCorrectionMessages.add(dedupeKey);
    }

    return {
      applied: retired.length > 0 || narrowed.length > 0 || saved.length > 0,
      retired,
      narrowed,
      saved,
    } satisfies MemoryCorrectionReceipt;
  },
);
