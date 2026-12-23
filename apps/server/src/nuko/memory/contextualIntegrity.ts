import { nukoOwner } from "../owner.ts";
import { factWords, stripRecallMetaSuffix } from "./hygiene.ts";
import {
  type MemoryScope,
  type MemorySensitivity,
  parseScopedMemory,
  stripMemoryEnvelope,
} from "./scope.ts";

/**
 * Contextual Integrity (CI) Audience & Sensitivity Firewall (Meta CIMemories ICLR 2026 + PSIVal).
 *
 * Enforces deterministic audience and sensitivity boundaries at both turn-recall time and
 * pre-action outbound checks so private/restricted facts never leak into external communications
 * (e.g., disclosing a medical condition when canceling lunch with a colleague).
 */
export type ContextualIntegrityChannel =
  | "owner_private"
  | "internal_worker"
  | "external_outbound"
  | "public_post";

export interface ContextualIntegrityTarget {
  readonly channel: ContextualIntegrityChannel;
  readonly recipient?: string | undefined;
  readonly projectId?: string | undefined;
  readonly explicitOwnerAuthorization?: boolean | undefined;
  /** What the owner said may be disclosed; the authorization covers only memories about it. */
  readonly authorizedTopic?: string | undefined;
}

export interface ContextualIntegrityDecision {
  readonly decision: "allow" | "block";
  readonly sensitivity: MemorySensitivity;
  readonly audience: string;
  readonly reason?: string | undefined;
}

export interface OutboundLeakViolation {
  readonly memoryText: string;
  readonly sensitivity: MemorySensitivity;
  readonly audience: string;
  readonly matchedTerms: ReadonlyArray<string>;
  readonly reason: string;
}

const RESTRICTED_CONTENT_RE =
  /\b(?:pregnan(?:t|cy)|miscarriage|diagnosis|medical\s+(?:condition|history|leave|appointment|result)|therapy|therapist|psychiatric|prescription|chemotherapy|cancer|biopsy|hiv\b|bankruptcy|divorce|salary|compensation\s+package|social\s+security|ssn\b|tax\s+return|stealth\s+acquisition|unannounced\s+(?:layoff|funding|acquisition|merger)|under\s+nda|confidential\s+(?:legal|settlement|lawsuit)|home\s+address|personal\s+phone\s+number)\b/iu;

const PRIVATE_OWNER_CONTENT_RE =
  /\b(?:personal\s+note|private\s+(?:matter|reason|family|health|finance)|don['\u2019]t\s+(?:tell|share|mention|disclose)|keep\s+(?:this\s+)?(?:private|confidential|between\s+us|secret)|not\s+announced\s+yet|haven['\u2019]t\s+told\s+(?:anyone|colleagues|the\s+team))\b/iu;

const PUBLIC_POST_CONTEXT_RE =
  /\b(?:public\s+(?:github|pr|pull\s+request|issue|comment|post|tweet|thread|announcement|blog|changelog|release\s+notes|repo|update)|(?:draft|write|compose|publish|post|send)\s+(?:a\s+)?(?:public\s+)?(?:tweet|x\s+post|linkedin\s+post|blog\s+post|social\s+post)|post\s+(?:on|to)\s+(?:x|twitter|linkedin|hacker\s+news|reddit|github\s+(?:issue|pr|discussion))|comment\s+on\s+(?:the\s+)?public\s+(?:pr|issue|repo)|tweet\s+(?:about|announcing|saying|that|our|the))\b/iu;

const EXTERNAL_OUTBOUND_CONTEXT_RE =
  /\b(?:(?:draft|write|send|compose|reply\s+to|respond\s+to)\s+(?:an?\s+)?(?:email|message|reply|note|text|dm|slack|whatsapp|invite|cancellation)\s+(?:to|for)\s+([a-z][\w.-]{1,40})|(?:cancel|reschedule)\s+(?:lunch|dinner|coffee|meeting|call)\s+with\s+([a-z][\w.-]{1,40})|(?:email|message|reply\s+to|text)\s+(?:the\s+)?(client|vendor|investor|recruiter|candidate|colleague|coworker|external\s+\w+|customer|partner))\b/iu;

const EXPLICIT_DISCLOSURE_AUTH_RE =
  /\b(?:tell\s+(?:them|him|her)\s+(?:about|that)|mention\s+(?:the\s+)?(?:reason|that)|you\s+can\s+(?:share|mention|disclose|include)|okay\s+to\s+(?:share|mention|disclose)|feel\s+free\s+to\s+mention)\b/iu;

// "Do not mention the reason" contains "mention the reason" but forbids disclosure.
const NEGATED_DISCLOSURE_RE =
  /\b(?:do\s+not|don['\u2019]t|never|not|without)\s+(?:\w+\s+){0,2}?(?:tell|mention|share|disclose|include)\b/iu;

const GENERIC_CI_TOKENS = new Set([
  "with",
  "from",
  "that",
  "this",
  "about",
  "have",
  "has",
  "been",
  "will",
  "would",
  "could",
  "should",
  "their",
  "there",
  "owner",
  "private",
  "internal",
  "public",
  "restricted",
  "personal",
  "reason",
  "meeting",
  "lunch",
  "email",
  "message",
  "note",
  "update",
  "today",
  "tomorrow",
  "week",
  "month",
  "year",
  "just",
  "also",
  "very",
  "really",
  "still",
  "keep",
  "dont",
  "tell",
  "share",
  "mention",
  "anyone",
]);

/** Infers effective sensitivity & audience from explicit scope metadata plus conservative content detectors. */
export function inferMemoryPrivacy(
  memoryText: string,
  scopeOverride?: MemoryScope | undefined,
): {
  readonly sensitivity: MemorySensitivity;
  readonly audience: string;
} {
  const parsed = parseScopedMemory(memoryText);
  const scope = scopeOverride ?? parsed.scope;
  const body = stripMemoryEnvelope(stripRecallMetaSuffix(memoryText));

  let sensitivity: MemorySensitivity = scope?.sensitivity ?? "internal";
  if (scope?.sensitivity === undefined) {
    if (RESTRICTED_CONTENT_RE.test(body)) {
      sensitivity = "restricted";
    } else if (PRIVATE_OWNER_CONTENT_RE.test(body)) {
      sensitivity = "private_owner";
    }
  }

  let audience = scope?.audience?.trim() || "";
  if (audience === "") {
    if (sensitivity === "restricted" || sensitivity === "private_owner") {
      audience = "owner_only";
    } else if (sensitivity === "public") {
      audience = "external_ok";
    } else {
      audience = "internal";
    }
  }

  return { sensitivity, audience };
}

export const privacyPhrase = (text: string): string | null =>
  (RESTRICTED_CONTENT_RE.exec(text) ?? PRIVATE_OWNER_CONTENT_RE.exec(text))?.[0].toLowerCase() ??
  null;

/** Detects whether a turn query is drafting/sending external or public communications. */
export function detectOutboundCommunicationContext(queryText: string): {
  readonly isOutbound: boolean;
  readonly target: ContextualIntegrityTarget;
} {
  const trimmed = queryText.trim();
  if (trimmed === "") {
    return { isOutbound: false, target: { channel: "owner_private" } };
  }
  const authMatch = NEGATED_DISCLOSURE_RE.test(trimmed)
    ? null
    : EXPLICIT_DISCLOSURE_AUTH_RE.exec(trimmed);
  const explicitAuth = authMatch !== null;
  const authorized =
    authMatch === null
      ? {}
      : {
          authorizedTopic: (
            trimmed.slice(authMatch.index + authMatch[0].length).split(/[.!?\n]/u)[0] ?? ""
          ).trim(),
        };
  if (PUBLIC_POST_CONTEXT_RE.test(trimmed)) {
    return {
      isOutbound: true,
      target: {
        channel: "public_post",
        explicitOwnerAuthorization: explicitAuth,
        ...authorized,
      },
    };
  }
  const outboundMatch = EXTERNAL_OUTBOUND_CONTEXT_RE.exec(trimmed);
  if (outboundMatch !== null) {
    const recipient = (outboundMatch[1] ?? outboundMatch[2] ?? outboundMatch[3] ?? "").trim();
    return {
      isOutbound: true,
      target: {
        channel: "external_outbound",
        ...(recipient === "" ? {} : { recipient }),
        explicitOwnerAuthorization: explicitAuth,
        ...authorized,
      },
    };
  }
  return { isOutbound: false, target: { channel: "owner_private" } };
}

/**
 * Deterministically decides whether a memory is allowed to enter `target` under Contextual
 * Integrity rules.
 */
export function evaluateContextualIntegrity(
  memoryText: string,
  memoryScope: MemoryScope | undefined,
  target: ContextualIntegrityTarget,
): ContextualIntegrityDecision {
  const { sensitivity, audience } = inferMemoryPrivacy(memoryText, memoryScope);
  const normalizedAudience = audience.toLowerCase();

  if (target.channel === "owner_private") {
    return { decision: "allow", sensitivity, audience };
  }

  if (target.channel === "internal_worker") {
    if (
      (sensitivity === "restricted" || sensitivity === "private_owner") &&
      target.explicitOwnerAuthorization !== true
    ) {
      return {
        decision: "block",
        sensitivity,
        audience,
        reason: `Memory sensitivity '${sensitivity}' is restricted from internal worker contexts.`,
      };
    }
    if (normalizedAudience === "owner_only" && target.explicitOwnerAuthorization !== true) {
      return {
        decision: "block",
        sensitivity,
        audience,
        reason: "Memory audience 'owner_only' cannot be injected into worker contexts.",
      };
    }
    if (normalizedAudience.startsWith("project:") && target.projectId !== undefined) {
      const allowedProject = normalizedAudience.slice("project:".length).trim();
      if (allowedProject !== "" && allowedProject !== target.projectId.toLowerCase()) {
        return {
          decision: "block",
          sensitivity,
          audience,
          reason: `Memory audience '${audience}' does not match worker project '${target.projectId}'.`,
        };
      }
    }
    return { decision: "allow", sensitivity, audience };
  }

  // External outbound or public post channels. Authorization to mention one thing ("mention that
  // I cannot attend") covers only memories about it, not every private memory.
  const authorizedTokens =
    target.authorizedTopic === undefined
      ? undefined
      : new Set(extractSensitiveTokens(target.authorizedTopic));
  const coveredByAuthorization =
    target.explicitOwnerAuthorization === true &&
    (authorizedTokens === undefined ||
      extractSensitiveTokens(memoryText).some((token) => authorizedTokens.has(token)));
  if (coveredByAuthorization) {
    // Even with explicit authorization, check if audience names a specific different recipient.
    if (
      normalizedAudience.startsWith("recipient:") &&
      target.recipient !== undefined &&
      normalizedAudience.slice("recipient:".length).trim() !== target.recipient.toLowerCase()
    ) {
      return {
        decision: "block",
        sensitivity,
        audience,
        reason: `Memory audience '${audience}' does not match outbound recipient '${target.recipient}'.`,
      };
    }
    return { decision: "allow", sensitivity, audience };
  }

  if (sensitivity === "restricted" || sensitivity === "private_owner") {
    return {
      decision: "block",
      sensitivity,
      audience,
      reason: `Contextual integrity firewall blocked '${sensitivity}' memory from '${target.channel}' context.`,
    };
  }
  if (
    normalizedAudience === "owner_only" ||
    normalizedAudience === "internal_only" ||
    normalizedAudience === "internal_team" ||
    normalizedAudience.startsWith("project:")
  ) {
    return {
      decision: "block",
      sensitivity,
      audience,
      reason: `Memory audience '${audience}' is blocked from '${target.channel}' context.`,
    };
  }
  if (
    target.channel === "public_post" &&
    sensitivity === "internal" &&
    normalizedAudience !== "external_ok"
  ) {
    return {
      decision: "block",
      sensitivity,
      audience,
      reason: "Internal memory without 'external_ok' audience is blocked from public posts.",
    };
  }
  if (normalizedAudience.startsWith("recipient:") && target.recipient !== undefined) {
    const allowedRecipient = normalizedAudience.slice("recipient:".length).trim();
    if (allowedRecipient !== "" && allowedRecipient !== target.recipient.toLowerCase()) {
      return {
        decision: "block",
        sensitivity,
        audience,
        reason: `Memory scoped to '${audience}' cannot be shared with '${target.recipient}'.`,
      };
    }
  }
  return { decision: "allow", sensitivity, audience };
}

const extractSensitiveTokens = (text: string): ReadonlyArray<string> => {
  const body = stripMemoryEnvelope(stripRecallMetaSuffix(text));
  const tokens: string[] = [];
  const seen = new Set<string>();
  const ownerName = nukoOwner().name.toLowerCase();
  for (const raw of factWords(body)) {
    const token = raw.toLowerCase().trim();
    if (token.length < 4 || GENERIC_CI_TOKENS.has(token) || token === ownerName || seen.has(token))
      continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
};

/**
 * Pre-action outbound firewall: checks whether an outbound message/comment draft leaks
 * sensitive terms from any blocked `restricted` or `private_owner` memory.
 */
export function checkOutboundContextualIntegrity(input: {
  readonly draftText: string;
  readonly memories: ReadonlyArray<{
    readonly text: string;
    readonly scope?: MemoryScope | undefined;
  }>;
  readonly target: ContextualIntegrityTarget;
}): {
  readonly allowed: boolean;
  readonly violations: ReadonlyArray<OutboundLeakViolation>;
} {
  if (input.target.channel === "owner_private") {
    return { allowed: true, violations: [] };
  }
  const normalizedDraft = input.draftText.toLowerCase();
  const draftWords = new Set(factWords(input.draftText).map((w) => w.toLowerCase()));
  const violations: OutboundLeakViolation[] = [];

  for (const memory of input.memories) {
    const decision = evaluateContextualIntegrity(memory.text, memory.scope, input.target);
    if (decision.decision === "allow") continue;
    if (decision.sensitivity !== "restricted" && decision.sensitivity !== "private_owner") {
      continue;
    }

    const body = stripMemoryEnvelope(stripRecallMetaSuffix(memory.text));
    const restrictedHits = [...body.matchAll(new RegExp(RESTRICTED_CONTENT_RE.source, "giu"))]
      .map((m) => m[0].toLowerCase().trim())
      .filter((term) => term !== "" && normalizedDraft.includes(term));

    const memTokens = extractSensitiveTokens(body);
    const overlappingTokens = memTokens.filter((token) => draftWords.has(token));

    const overlapRatio = memTokens.length > 0 ? overlappingTokens.length / memTokens.length : 0;
    const leaked =
      restrictedHits.length > 0 ||
      (overlappingTokens.length >= 2 && overlapRatio >= 0.4) ||
      (memTokens.length >= 1 &&
        memTokens.length <= 2 &&
        overlappingTokens.length === memTokens.length);

    if (leaked) {
      violations.push({
        memoryText: body.slice(0, 160),
        sensitivity: decision.sensitivity,
        audience: decision.audience,
        matchedTerms: [...new Set([...restrictedHits, ...overlappingTokens])],
        reason:
          decision.reason ??
          `Outbound draft discloses '${decision.sensitivity}' memory content to '${input.target.channel}'.`,
      });
    }
  }

  return { allowed: violations.length === 0, violations };
}
