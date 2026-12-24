import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ownerWords } from "../owner.ts";
import { cachedServiceAccountMappings, type ServiceAccountMapping } from "../serviceAccounts.ts";
import {
  getAttachedMemoryControlSql,
  isMessageSuppressedByControlRules,
  listActiveControlRules,
} from "./controlRules.ts";
import type { MemoryMatch } from "./engines.ts";
import { mirrorStructuredFactToKnowledge } from "./modalityRouter.ts";
import {
  canonicalAccountName,
  extractAccountTokens,
  extractMachineMentions,
  extractNamedAccountMentions,
  extractPurposeCategories,
  extractServiceMentions,
  formatMemoryWithScope,
  type MemoryScope,
  normalizeMemoryScope,
} from "./scope.ts";
import { holdsSecret } from "./secrets.ts";

/** Nothing reads recent recalls any more. Delete this with its call in BotMemory.ts. */
export function recordRecentRecall(
  _botThreadId: ThreadId,
  _matches: ReadonlyArray<Pick<MemoryMatch, "memory" | "text" | "stale">>,
): void {}

export interface ParsedMemoryCorrection {
  /** The owner's own words, without what they quoted. */
  readonly text: string;
  /** The service, account, machine or purpose the correction is about. */
  readonly scope?: MemoryScope | undefined;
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

const VAGUE_CHOICES = new Set([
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

// "Use Thursday instead of Tuesday" is about one plan, never a standing choice.
const DAY_OR_TIME =
  /^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|tonight|\d{1,2}(?::\d{2})?(?:am|pm)?)$/u;

const isVagueChoice = (value: string): boolean => {
  const tokens = value
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((t) => t !== "");
  return tokens.every((t) => VAGUE_CHOICES.has(t) || DAY_OR_TIME.test(t));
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
const FOR_SERVICE_USE_RE = new RegExp(
  String.raw`\bfor\s+(?<target>[a-z0-9._\s/-]{2,40}?)\s*(?:,|;|:)?\s*(?:use|open)\s+(?:the\s+)?(?<right>${CHOICE_EXPR})`,
  "iu",
);
const RETIRE_ONLY_RE = new RegExp(
  String.raw`\b(?:we\s+(?:don't|do\s+not|no\s+longer)\s+use|(?:stop|quit)\s+using|(?:don't|do\s+not|never)\s+use)\s+(?:the\s+)?(?<wrong>${CHOICE_EXPR})(?:\s+(?:anymore|for\s+everything|for\s+all\s+browser\s+\w+|for\s+(?<target>[a-z0-9._/-]{2,30})))`,
  "iu",
);

const MAX_SAVED_CHARS = 600;

const wordsAround = (text: string, at: number): string => {
  if (text.length <= MAX_SAVED_CHARS) return text;
  const start = Math.max(0, Math.min(at - MAX_SAVED_CHARS / 2, text.length - MAX_SAVED_CHARS));
  const end = start + MAX_SAVED_CHARS;
  const words = text.slice(start, end).toWellFormed().trim();
  return `${start === 0 ? "" : "…"}${words}${end >= text.length ? "" : "…"}`;
};

/**
 * Recognizes an explicit, lasting correction of a choice ("use X instead of Y", "don't use Y, use
 * X", "Y is only for Z"), question-card replies included. Returns null for ordinary messages,
 * news, questions, one-off overrides, hypotheticals and secrets.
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

  const firstMatch = (patterns: ReadonlyArray<RegExp>) => {
    for (const pattern of patterns) {
      const match = pattern.exec(ownText);
      if (match !== null) return match;
    }
    return null;
  };
  const narrowed = firstMatch(NARROW_PATTERNS);
  const replaced = firstMatch([
    WHY_USE_RE,
    DONT_USE_REPLACE_RE,
    NOT_WRONG_USE_RIGHT_RE,
    USE_RIGHT_NOT_WRONG_RE,
  ]);
  const retired = narrowed === null && replaced === null ? RETIRE_ONLY_RE.exec(ownText) : null;
  const found = narrowed ?? replaced ?? retired;
  if (found === null) return null;

  const rejected = validChoice(found.groups?.wrong);
  if (rejected === undefined) return null;
  const forService =
    replaced === null && narrowed !== null ? FOR_SERVICE_USE_RE.exec(ownText) : null;
  const replacement = validChoice((replaced ?? forService)?.groups?.right);
  if (rejected.toLowerCase() === replacement?.toLowerCase()) return null;
  if (isVagueChoice(rejected) && (replacement === undefined || isVagueChoice(replacement))) {
    return null;
  }

  // The scope is what the choice is for: neither the choices themselves nor what the rejected one
  // stays right for.
  const notTheScope = new Set(
    [narrowed?.groups?.scope, rejected, replacement].flatMap((words) =>
      words === undefined ? [] : extractServiceMentions(words, mappings),
    ),
  );
  const servicesIn = (text: string) =>
    extractServiceMentions(text, mappings).filter((service) => !notTheScope.has(service));
  const contextText = [quotedContext, priorBotReply ?? ""].filter((s) => s !== "").join(" ");
  const target = cleanPhrase((forService ?? retired)?.groups?.target);
  const ownServices = servicesIn(target ?? ownText);
  const purposes = extractPurposeCategories(`${ownText} ${contextText}`);
  const scope = normalizeMemoryScope({
    service: formatDisplayList(ownServices.length > 0 ? ownServices : servicesIn(contextText)),
    account: extractAccountHint(ownText, rejected, mappings),
    machine: formatDisplayList(extractMachineMentions(`${ownText} ${contextText}`, mappings)),
    purpose: purposes.length === 1 ? purposes[0] : undefined,
  });
  return {
    text: wordsAround(ownText, found.index),
    ...(scope === undefined ? {} : { scope }),
  };
}

/**
 * Saves an explicit correction in the owner's own words, so later turns follow it even if the Bot
 * saves nothing. It ends no memory: the Bot does that with `t3_bot_forget`, one line at a time.
 */
export const saveOwnerCorrection = Effect.fn("NukoMemory.saveOwnerCorrection")(function* (input: {
  readonly botThreadId: ThreadId;
  readonly messageText: string;
  readonly messageId: string;
  readonly priorBotReply?: string | undefined;
  readonly memory: {
    readonly remember: (
      caller: ThreadId,
      text: string,
      saveId?: string,
    ) => Effect.Effect<unknown, Error>;
  };
}) {
  const correction = parseMemoryCorrection(input.messageText, input.priorBotReply);
  if (correction === null) return;
  const line = formatMemoryWithScope(correction.text, {
    scope: correction.scope,
    source: ownerWords().name,
  });
  // The message's id names the save, so a turn accepted twice saves it once.
  yield* input.memory.remember(input.botThreadId, line, `owner-correction-${input.messageId}`);
  const sql = getAttachedMemoryControlSql();
  if (
    sql === undefined ||
    isMessageSuppressedByControlRules(
      listActiveControlRules(input.botThreadId),
      input.messageId,
      line,
      correction.scope,
    )
  ) {
    return;
  }
  yield* mirrorStructuredFactToKnowledge(sql, {
    botThreadId: input.botThreadId,
    memory: "own",
    text: line,
    evidenceRef: `owner-correction:${input.messageId}`,
    isOwnerCorrection: true,
    originClass: "owner",
    sessionKind: "interactive",
  }).pipe(Effect.ignoreCause({ log: true }));
});
