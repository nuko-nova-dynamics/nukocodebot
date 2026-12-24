import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { recordKnowledge, type RecordKnowledgeResult } from "../rsi/knowledge.ts";
import { extractAndRecordCausalEdges } from "../rsi/knowledgeGraph.ts";
import { ensureRsiTables } from "../rsi/store.ts";
import { inferMemoryPrivacy } from "./contextualIntegrity.ts";
import { isStatusLine, stripRecallMetaSuffix } from "./hygiene.ts";
import {
  type MemoryOriginClass,
  type MemorySessionKind,
  isPromotionEligibleOrigin,
  resolveWriteProvenance,
} from "./provenance.ts";
import {
  extractMachineMentions,
  extractPurposeCategories,
  extractServiceMentions,
  type MemoryScope,
  parseScopedMemory,
  stripMemoryEnvelope,
} from "./scope.ts";
import { holdsSecret } from "./secrets.ts";
import { isCompletedStateClaim } from "./stateTransition.ts";

/**
 * Zero-LLM write-time modality router: mirrors durable facts into `nuko_rsi_knowledge`,
 * assigns 24h TTL to transient status lines, and leaves episodic notes out of structured facts.
 */
export type MemoryWriteModality = "structured_fact" | "transient_status" | "episodic_note";

export interface ModalityClassification {
  readonly modality: MemoryWriteModality;
  readonly mirrorToKnowledge: boolean;
  readonly topic: string;
  readonly aliases: ReadonlyArray<string>;
  readonly autoExpiryMs?: number | undefined;
  readonly confidence: number;
  readonly sourceType: "owner" | "experience";
  readonly reason: string;
}

const TRANSIENT_AUTO_EXPIRY_MS = 24 * 60 * 60_000;

const KEY_VALUE_FACT_RE =
  /^(?:[\p{L}\p{N}_./-]{2,40}(?:\s+[\p{L}\p{N}_./-]{1,30}){0,4})\s*(?::|=|is\s+(?:now\s+)?|are\s+(?:now\s+)?|uses?|runs?\s+on|lives?\s+(?:on|at|in)|points?\s+to|deploys?\s+to|defaults?\s+to|switched\s+to|migrated\s+to|moved\s+to)\s+\S+/iu;

const DURABLE_RULE_CUE_RE =
  /\b(?:always|never|prefer(?:s)?|default(?:s)?\s+to|must\s+(?:use|run|keep|ask)|do\s+not\s+use|don['\u2019]t\s+use|use\s+[\w.-]+\s+instead\s+of|configured\s+(?:on|with|for)|deployed\s+(?:to|on)|hosted\s+on|account\s+is|port\s+\d+|endpoint\s+is)\b/iu;

function deriveKnowledgeTopic(body: string, scope: MemoryScope | undefined): string {
  const scopeParts: string[] = [];
  if (scope?.service !== undefined) scopeParts.push(scope.service);
  if (scope?.machine !== undefined) scopeParts.push(scope.machine);
  if (scope?.account !== undefined) scopeParts.push(scope.account);
  if (scope?.purpose !== undefined) scopeParts.push(scope.purpose);
  if (scopeParts.length > 0) {
    return scopeParts.join(" / ").slice(0, 120);
  }
  const services = extractServiceMentions(body);
  const machines = extractMachineMentions(body);
  const purposes = extractPurposeCategories(body);
  const entities = [...new Set([...services, ...machines, ...purposes])];
  if (entities.length > 0) {
    return entities.slice(0, 3).join(" / ").slice(0, 120);
  }
  // Extract leading subject phrase before key-value separator or verb.
  const colonIdx = body.indexOf(":");
  if (colonIdx >= 3 && colonIdx <= 60) {
    return body.slice(0, colonIdx).trim();
  }
  const words = body
    .replace(/[^\p{L}\p{N}_./-]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 2)
    .slice(0, 5);
  return words.join(" ").slice(0, 120) || "general fact";
}

function deriveKnowledgeAliases(
  body: string,
  scope: MemoryScope | undefined,
  topic: string,
): ReadonlyArray<string> {
  const aliases = new Set<string>();
  const add = (value: string | undefined) => {
    const clean = value?.trim().toLowerCase();
    if (clean !== undefined && clean.length >= 2) aliases.add(clean);
  };
  add(scope?.service);
  add(scope?.account);
  add(scope?.machine);
  add(scope?.purpose);
  for (const svc of extractServiceMentions(body)) add(svc);
  for (const mach of extractMachineMentions(body)) add(mach);
  for (const purp of extractPurposeCategories(body)) add(purp);
  // Add compact synonym expansions for common infrastructure/ops vocabulary (SIRA-style).
  const lower = `${topic} ${body}`.toLowerCase();
  if (/\b(?:prod|production)\b/u.test(lower)) {
    aliases.add("prod");
    aliases.add("production");
  }
  if (/\b(?:staging|stage)\b/u.test(lower)) {
    aliases.add("staging");
    aliases.add("stage");
  }
  if (/\b(?:sms|otp|verification\s+code)\b/u.test(lower)) {
    aliases.add("sms");
    aliases.add("otp");
    aliases.add("verification");
  }
  if (/\b(?:deploy|deployment|release|rollout)\b/u.test(lower)) {
    aliases.add("deploy");
    aliases.add("deployment");
    aliases.add("release");
  }
  return [...aliases].slice(0, 16);
}

/**
 * Deterministically classifies a memory write with zero LLM calls.
 */
export function classifyMemoryModality(
  text: string,
  options?: {
    readonly until?: string | undefined;
    readonly isOwnerCorrection?: boolean | undefined;
    readonly originClass?: MemoryOriginClass | undefined;
  },
): ModalityClassification {
  const parsed = parseScopedMemory(text);
  const body = stripMemoryEnvelope(stripRecallMetaSuffix(text)).trim();
  const topic = deriveKnowledgeTopic(body, parsed.scope);
  const aliases = deriveKnowledgeAliases(body, parsed.scope, topic);

  if (body === "" || holdsSecret(text)) {
    return {
      modality: "episodic_note",
      mirrorToKnowledge: false,
      topic,
      aliases,
      confidence: 0,
      sourceType: "experience",
      reason: "empty or holds secret",
    };
  }

  // Transient work-in-progress status lines get 24h auto-expiry and NEVER enter nuko_rsi_knowledge.
  const isCompleted = isCompletedStateClaim(body);
  if (isStatusLine(body) && !isCompleted && options?.isOwnerCorrection !== true) {
    return {
      modality: "transient_status",
      mirrorToKnowledge: false,
      topic,
      aliases,
      ...(options?.until === undefined ? { autoExpiryMs: TRANSIENT_AUTO_EXPIRY_MS } : {}),
      confidence: 0.5,
      sourceType: "experience",
      reason: "transient status line auto-expired (24h) and excluded from Tier-0 knowledge",
    };
  }

  const isOwner = options?.isOwnerCorrection === true || options?.originClass === "owner";
  const hasScope =
    parsed.scope?.service !== undefined ||
    parsed.scope?.account !== undefined ||
    parsed.scope?.machine !== undefined ||
    parsed.scope?.purpose !== undefined;
  const isStructured =
    isOwner ||
    hasScope ||
    isCompleted ||
    KEY_VALUE_FACT_RE.test(body) ||
    DURABLE_RULE_CUE_RE.test(body);

  if (isStructured) {
    return {
      modality: "structured_fact",
      mirrorToKnowledge: true,
      topic,
      aliases,
      confidence:
        options?.isOwnerCorrection === true ? 0.92 : isOwner ? 0.88 : hasScope ? 0.85 : 0.8,
      sourceType: isOwner ? "owner" : "experience",
      reason:
        options?.isOwnerCorrection === true
          ? "owner correction auto-mirrored to Tier-0 knowledge"
          : hasScope
            ? "scoped durable rule/fact auto-mirrored to Tier-0 knowledge"
            : isCompleted
              ? "completed state transition auto-mirrored to Tier-0 knowledge"
              : "key-value/durable fact auto-mirrored to Tier-0 knowledge",
    };
  }

  return {
    modality: "episodic_note",
    mirrorToKnowledge: false,
    topic,
    aliases,
    confidence: 0.65,
    sourceType: isOwner ? "owner" : "experience",
    reason: "free-form episodic note kept in vector/graph engines only",
  };
}

/**
 * Mirrors qualifying durable facts into `nuko_rsi_knowledge` (with provenance, CI sensitivity,
 * audience, and aliases) so Tier-0 local recall is populated automatically on every write.
 */
export const mirrorStructuredFactToKnowledge = Effect.fn("MemoryModalityRouter.mirrorToKnowledge")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly memory: "own" | "shared";
      readonly text: string;
      readonly evidenceRef: string;
      readonly untilIso?: string | null | undefined;
      readonly projectId?: ProjectId | null | undefined;
      readonly isOwnerCorrection?: boolean | undefined;
      readonly originClass?: MemoryOriginClass | undefined;
      readonly sessionKind?: MemorySessionKind | undefined;
      readonly sourceRunId?: string | null | undefined;
    },
  ): Effect.fn.Return<RecordKnowledgeResult | null> {
    const classification = classifyMemoryModality(input.text, {
      until: input.untilIso ?? undefined,
      isOwnerCorrection: input.isOwnerCorrection,
      originClass: input.originClass,
    });
    if (!classification.mirrorToKnowledge) return null;

    const provenance = resolveWriteProvenance({
      botThreadId: input.botThreadId,
      runId: input.sourceRunId,
      explicitOriginClass: input.originClass ?? (input.isOwnerCorrection ? "owner" : "bot_derived"),
      sessionKind: input.sessionKind,
      text: input.text,
    });
    // Never mirror externally tainted or routine facts into shared Tier-0 knowledge.
    const scope: "private" | "shared" =
      input.memory === "shared" && isPromotionEligibleOrigin(provenance) ? "shared" : "private";
    const privacy = inferMemoryPrivacy(input.text, parseScopedMemory(input.text).scope);

    yield* ensureRsiTables(sql).pipe(Effect.ignore);
    const recorded = yield* recordKnowledge(sql, {
      botThreadId: input.botThreadId,
      scope,
      ...(input.projectId == null ? {} : { projectId: input.projectId }),
      topic: classification.topic,
      claim: input.text.trim(),
      evidence: [input.evidenceRef],
      sourceType: classification.sourceType,
      sourceRef: input.evidenceRef.slice(0, 320),
      confidence: provenance.taintedByExternal
        ? Math.min(0.55, classification.confidence)
        : classification.confidence,
      freshnessDays: input.isOwnerCorrection === true ? 90 : 45,
      expiresAt: input.untilIso ?? null,
      originClass: provenance.originClass,
      sessionKind: provenance.sessionKind,
      taintedByExternal: provenance.taintedByExternal,
      aliases: classification.aliases,
      sensitivity: privacy.sensitivity,
      audience: privacy.audience,
    }).pipe(Effect.orElseSucceed(() => null));

    // Deterministically extract causal/replacement/dependency edges into the local KG, linked to
    // the knowledge row they came from. A claim kept only as a minority hypothesis gets no edges.
    if (recorded !== null && recorded.action !== "minority_retained") {
      yield* extractAndRecordCausalEdges(sql, {
        botThreadId: input.botThreadId,
        scope,
        claim: input.text.trim(),
        confidence: provenance.taintedByExternal
          ? Math.min(0.55, classification.confidence)
          : classification.confidence,
        evidence: [input.evidenceRef],
        knowledgeId: recorded.entry.id,
      }).pipe(Effect.ignore);
    }

    return recorded;
  },
);
