import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoBotTurnOwnerMessage, nukoCallerRunFor } from "../botTurnNote.ts";
import { holdsSecret } from "../memory/secrets.ts";
import {
  checkOutboundContextualIntegrity,
  type ContextualIntegrityTarget,
} from "../memory/contextualIntegrity.ts";
import type { MemoryScope } from "../memory/scope.ts";
import { ownerRegExp, ownerWords, renderOwnerText } from "../owner.ts";
import { ownerMessageWithholdsMerge } from "./lineage.ts";
import { nukoDeriveBotTurnTaskGrant } from "./propagate.ts";
import {
  activeRsiCompilerStore,
  hasLiveOwnerCorrection,
  type RegressionSurface,
  type RsiCompilerStore,
} from "./rsiCompiler.ts";
import { canonicalStandingRuleKey, matchesCompiledGuard } from "./standingGuard.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./store.ts";
import {
  getTurnObservations,
  observationContradictsLiveClaim,
  parseCanonicalPullRequestUrl,
  type TurnObservation,
} from "./turnObservations.ts";

export type RepoVisibility = "public" | "private";

export type PreActionViolationCode =
  | "context_cap_policy"
  | "fresh_worker_context_rot"
  | "unrequested_approval"
  | "ci_runner_visibility"
  | "human_time_estimate"
  | "unverified_live_status"
  | "false_julio_rule_attribution"
  | "recurring_human_friction_default"
  | "prescriptive_open_delegation"
  | "redundant_merge_ask"
  | "named_model_mismatch"
  | "contextual_integrity_leak";

type NamedModelFamily =
  | "deepseek"
  | "muse-ember"
  | "claude"
  | "claude-opus"
  | "claude-sonnet"
  | "claude-haiku"
  | "claude-mythos"
  | "claude-fable"
  | "codex-gpt"
  | "gemini"
  | "glm"
  | "grok"
  | "kimi"
  | "qwen"
  | "minimax";

const MODEL_FAMILY_SPECS: ReadonlyArray<{
  readonly family: NamedModelFamily;
  readonly label: string;
  readonly modelIdRe: RegExp;
  readonly instanceHintRe?: RegExp;
  readonly textTokenPattern: string;
}> = [
  {
    family: "deepseek",
    label: "DeepSeek",
    modelIdRe: /deepseek/iu,
    instanceHintRe: /deepseek/iu,
    textTokenPattern: "deepseek(?:[-\\s.]?v?\\d+(?:\\.\\d+)*(?:[-\\s]?(?:flash|pro|chat|r\\d+))?)?",
  },
  {
    family: "muse-ember",
    label: "Muse Ember",
    modelIdRe: /\bmuse\b|muse[-_/]|ember/iu,
    instanceHintRe: /\bmuse\b|ember/iu,
    textTokenPattern:
      "(?:muse(?:[-\\s]+ember(?:[-\\s.]?\\d+(?:\\.\\d+)*)?)?|ember(?:[-\\s.]?\\d+(?:\\.\\d+)*)?)",
  },
  {
    family: "claude-opus",
    label: "Claude Opus",
    modelIdRe: /opus/iu,
    instanceHintRe: /opus/iu,
    textTokenPattern: "(?:claude[-\\s]+)?opus(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "claude-sonnet",
    label: "Claude Sonnet",
    modelIdRe: /sonnet/iu,
    instanceHintRe: /sonnet/iu,
    textTokenPattern: "(?:claude[-\\s]+)?sonnet(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "claude-haiku",
    label: "Claude Haiku",
    modelIdRe: /haiku/iu,
    instanceHintRe: /haiku/iu,
    textTokenPattern: "(?:claude[-\\s]+)?haiku(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "claude-mythos",
    label: "Claude Mythos",
    modelIdRe: /mythos/iu,
    instanceHintRe: /mythos/iu,
    textTokenPattern: "(?:claude[-\\s]+)?mythos(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "claude-fable",
    label: "Claude Fable",
    modelIdRe: /fable/iu,
    instanceHintRe: /fable/iu,
    textTokenPattern: "(?:claude[-\\s]+)?fable(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "claude",
    label: "Claude",
    modelIdRe: /claude/iu,
    textTokenPattern: "claude(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "codex-gpt",
    label: "Codex/GPT",
    modelIdRe: /(?:^|[-_/])(?:gpt|codex|o[134])(?:[-_.\d]|$)|-sol\b|-luna\b/iu,
    instanceHintRe: /\bgpt\b|\bsol\b|\bluna\b/iu,
    textTokenPattern: "(?:codex|gpt(?:[-\\s.]?\\d+(?:\\.\\d+)*(?:[-\\s]?(?:sol|luna|codex))?)?)",
  },
  {
    family: "gemini",
    label: "Gemini/Neon",
    modelIdRe: /gemini|neon|argon|carbon|hydrogen/iu,
    instanceHintRe: /gemini|neon|argon|carbon/iu,
    textTokenPattern:
      "(?:gemini(?:[-\\s.]?\\d+(?:\\.\\d+)*(?:[-\\s]?(?:pro|flash|neon|argon|carbon))?)?|neon)",
  },
  {
    family: "glm",
    label: "GLM",
    modelIdRe: /(?:^|[-_/])glm(?:[-_.\d]|$)/iu,
    instanceHintRe: /(?:^|[-_])glm(?:[-_\d]|$)/iu,
    textTokenPattern: "glm(?:[-\\s.]?\\d+(?:\\.\\d+)*(?:[-\\s]?flash)?)?",
  },
  {
    family: "grok",
    label: "Grok",
    modelIdRe: /grok/iu,
    instanceHintRe: /grok/iu,
    textTokenPattern: "grok(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "kimi",
    label: "Kimi",
    modelIdRe: /kimi/iu,
    instanceHintRe: /kimi/iu,
    textTokenPattern: "kimi(?:[-\\s.]?k?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "qwen",
    label: "Qwen",
    modelIdRe: /qwen/iu,
    instanceHintRe: /qwen/iu,
    textTokenPattern: "qwen(?:[-\\s.]?\\d+(?:\\.\\d+)*)?",
  },
  {
    family: "minimax",
    label: "MiniMax",
    modelIdRe: /minimax/iu,
    instanceHintRe: /minimax/iu,
    textTokenPattern: "minimax(?:[-\\s.]?m?\\d+(?:\\.\\d+)*)?",
  },
];

const MODEL_FAMILY_LABEL = new Map<NamedModelFamily, string>(
  MODEL_FAMILY_SPECS.map((spec) => [spec.family, spec.label]),
);

const DRIVER_TO_FAMILY: Readonly<Record<string, NamedModelFamily>> = {
  claudeAgent: "claude",
  codex: "codex-gpt",
  antigravity: "gemini",
  muse: "muse-ember",
  cursor: "grok",
};

const CODE_TOPIC_TITLE_RE =
  /^(?:fix|bug|pr\b|issue\b|review\s+pr\b|refactor|add\b|update\b|test|guard|debug|investigate|integrate|integration|support|migrate|upgrade|document|docs)\b/iu;

const CLAUDE_SUBFAMILIES: ReadonlySet<NamedModelFamily> = new Set([
  "claude-opus",
  "claude-sonnet",
  "claude-haiku",
  "claude-mythos",
  "claude-fable",
]);

function actualMatchesRequestedFamily(
  actual: NamedModelFamily,
  requested: NamedModelFamily,
): boolean {
  if (actual === requested) return true;
  // Generic "Claude" accepts any Claude variant; a named variant ("Sonnet") requires that variant.
  if (requested === "claude" && CLAUDE_SUBFAMILIES.has(actual)) return true;
  return false;
}

function classifyActualModelFamily(
  model: string | null | undefined,
  driverKind: string | null | undefined,
): NamedModelFamily | null {
  const trimmed = model?.trim() ?? "";
  if (trimmed !== "" && trimmed.toLowerCase() !== "default") {
    for (const spec of MODEL_FAMILY_SPECS) {
      if (spec.modelIdRe.test(trimmed)) return spec.family;
    }
  }
  if (driverKind !== null && driverKind !== undefined) {
    return DRIVER_TO_FAMILY[driverKind] ?? null;
  }
  return null;
}

function stripQuotedCodeSpans(text: string): string {
  return text.replace(/```[\s\S]*?```/gu, " ").replace(/`[^`\n]+`/gu, " ");
}

function matchFamiliesInListText(text: string): Set<NamedModelFamily> {
  const found = new Set<NamedModelFamily>();
  for (const spec of MODEL_FAMILY_SPECS) {
    const re = new RegExp(`\\b${spec.textTokenPattern}\\b`, "iu");
    if (re.test(text)) found.add(spec.family);
  }
  // Drop generic "claude" when a more specific Claude variant (Opus/Sonnet/Haiku/...) was matched.
  if (found.has("claude") && [...found].some((f) => CLAUDE_SUBFAMILIES.has(f))) {
    found.delete("claude");
  }
  return found;
}

const MODEL_LIST_SEP = "(?:\\s*,\\s*(?:and\\s+)?|\\s+(?:and|or|vs\\.?|\\+)\\s+|\\s*\\/\\s*)";
const ANY_MODEL_TOKEN = MODEL_FAMILY_SPECS.map((s) => s.textTokenPattern).join("|");
const MODEL_LIST_PATTERN = `(?:${ANY_MODEL_TOKEN})(?:${MODEL_LIST_SEP}(?:${ANY_MODEL_TOKEN}))*`;

// Direct model assignment in a child brief (never bare "with X" like "integration with DeepSeek" or "compare with Opus").
const BRIEF_ASSIGNMENT_RE = new RegExp(
  `(?:^|[.\\n;])\\s*(?:you\\s+are\\s+(?:the\\s+)?|act\\s+as\\s+(?:the\\s+)?|panelist\\s*[:=-]\\s*|model\\s*[:=]\\s*|target\\s*[:=]\\s*|run(?:\\s+(?:this|it))?\\s+(?:on|using|via)\\s+|launch(?:\\s+(?:this|it))?\\s+(?:on|using|via)\\s+)(?:the\\s+)?(${MODEL_LIST_PATTERN})\\b|\\b(${ANY_MODEL_TOKEN})\\s+(?:panelist|slot|seat)\\b`,
  "giu",
);

// Owner routing intent (supports single model and multi-model panels like "Run a panel with Opus and Muse Ember",
// "Run DeepSeek on this", "Ask DeepSeek to review", "Have Muse Ember check...").
const OWNER_ROUTING_RE = new RegExp(
  `\\b(?:(?:run|launch|start|do)\\s+(?:a\\s+|an\\s+|the\\s+)?(?:panel|comparison|review|pass|check|eval)\\s+(?:with|on|using|via|across|of)\\s+|(?:run|launch|use|using|via|ask|have|send\\s+(?:this|it)\\s+to|delegate\\s+(?:this|it)?\\s*to|assign\\s+(?:this|it)?\\s*to|try)\\s+(?:the\\s+)?(?:model\\s+)?|(?:run|launch|do)\\s+(?:this|it)\\s+on\\s+)(${MODEL_LIST_PATTERN})\\b`,
  "giu",
);

const OWNER_CODE_TOPIC_RE =
  /\b(?:fix|bug|issue|pr\s*#?\d*|routing|guard|integration|adapter|driver|provider|support|token|reload|test)\b/iu;

function explicitAssignedFamiliesInTitle(title: string): Set<NamedModelFamily> {
  const trimmed = title.trim();
  if (trimmed === "" || CODE_TOPIC_TITLE_RE.test(trimmed)) return new Set();
  const found = new Set<NamedModelFamily>();
  for (const spec of MODEL_FAMILY_SPECS) {
    const titleRe = new RegExp(
      `^(?:panel(?:ist)?\\s*[:\\u2014-]\\s*)?${spec.textTokenPattern}(?:$|\\s*[:\\u2014-]|\\s+(?:panelist|panel|review|reviewer|check|analysis|opinion|take|audit|worker|agent|child|slot|seat|pass)\\b)|\\b${spec.textTokenPattern}\\s+(?:panelist|slot|seat)\\b`,
      "iu",
    );
    if (titleRe.test(trimmed)) {
      found.add(spec.family);
    }
  }
  if (found.has("claude") && [...found].some((f) => CLAUDE_SUBFAMILIES.has(f))) {
    found.delete("claude");
  }
  return found;
}

function explicitAssignedFamiliesInBrief(brief: string): Set<NamedModelFamily> {
  const cleaned = stripQuotedCodeSpans(brief);
  const found = new Set<NamedModelFamily>();
  for (const match of cleaned.matchAll(BRIEF_ASSIGNMENT_RE)) {
    const listText = match[1] ?? match[2] ?? "";
    for (const family of matchFamiliesInListText(listText)) {
      found.add(family);
    }
  }
  if (found.has("claude") && [...found].some((f) => CLAUDE_SUBFAMILIES.has(f))) {
    found.delete("claude");
  }
  return found;
}

const MODEL_DEPENDENCY_SUFFIX_RE =
  /^\s*(?:as\s+(?:the\s+|an?\s+)?(?:upstream|backend|api|provider|endpoint|client|fallback|target\s+api)\b|(?:api|sdk|endpoint|integration|client|routing|model\s+guard|wrapper|proxy|token)\b)/iu;

const EXPLICIT_DELEGATE_LEAD_RE =
  /^(?:(?:run|launch|start|do)\s+(?:a\s+|an\s+|the\s+)?(?:panel|comparison|review|pass|check|eval)\b|(?:ask|have|delegate|assign)\b|(?:run|launch|send)\s+(?:this|it)\s+(?:on|to)\b|(?:run|launch)\s+(?:the\s+)?(?:model\s+)?)/iu;

function explicitRequestedFamiliesInOwnerMessage(ownerMessage: string): Set<NamedModelFamily> {
  const cleaned = stripQuotedCodeSpans(ownerMessage);
  const found = new Set<NamedModelFamily>();
  for (const match of cleaned.matchAll(OWNER_ROUTING_RE)) {
    const matchIndex = match.index ?? 0;
    const matchEnd = matchIndex + match[0].length;
    // Inspect only the current sentence/clause so an earlier sentence ("Fix the integration. Ask DeepSeek...") never suppresses an explicit request.
    const beforeMatch = cleaned.slice(0, matchIndex);
    const sentenceBreak = Math.max(
      beforeMatch.lastIndexOf("."),
      beforeMatch.lastIndexOf("!"),
      beforeMatch.lastIndexOf("?"),
      beforeMatch.lastIndexOf("\n"),
      beforeMatch.lastIndexOf(";"),
    );
    const clausePrefix = beforeMatch.slice(sentenceBreak + 1);
    const clauseSuffix = cleaned.slice(matchEnd, matchEnd + 48);
    if (MODEL_DEPENDENCY_SUFFIX_RE.test(clauseSuffix)) {
      continue;
    }
    if (OWNER_CODE_TOPIC_RE.test(clausePrefix) && !EXPLICIT_DELEGATE_LEAD_RE.test(match[0])) {
      continue;
    }
    const listText = match[1] ?? "";
    for (const family of matchFamiliesInListText(listText)) {
      found.add(family);
    }
  }
  if (found.has("claude") && [...found].some((f) => CLAUDE_SUBFAMILIES.has(f))) {
    found.delete("claude");
  }
  return found;
}

/** Concise provider + requested/executed model echo returned to Bots on launch/delegation. */
export function formatLaunchedAs(
  providerInstanceId: string,
  model: string | null | undefined,
  executedModel: string | null | undefined,
): string {
  const requested =
    model && model.trim() !== "" ? `${providerInstanceId}/${model}` : providerInstanceId;
  const executed = executedModel && executedModel.trim() !== "" ? executedModel : "pending";
  return `${requested} (executed: ${executed})`;
}

function checkNamedModelMismatch(input: {
  readonly title?: string | undefined;
  readonly brief: string;
  readonly ownerMessage?: string | undefined;
  readonly requestedProviderInstanceId?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly requestedDriverKind?: string | undefined;
}): PreActionVerdict {
  const provider = input.requestedProviderInstanceId?.trim();
  const model = input.requestedModel?.trim();
  const actualFamily = classifyActualModelFamily(model, input.requestedDriverKind);
  const actualLabel =
    actualFamily === null ? null : (MODEL_FAMILY_LABEL.get(actualFamily) ?? actualFamily);
  const requestedDesc =
    provider && model ? `${provider} / ${model}` : (model ?? provider ?? actualLabel);

  // 1. Misleading provider instance name contradicting the actual model (e.g. claude_deepseek running claude-opus-5-5).
  if (actualFamily !== null && provider !== undefined && provider !== "") {
    for (const spec of MODEL_FAMILY_SPECS) {
      if (
        spec.instanceHintRe !== undefined &&
        !actualMatchesRequestedFamily(actualFamily, spec.family) &&
        spec.instanceHintRe.test(provider)
      ) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: `Blocked: provider instance "${provider}" names ${spec.label}, but the requested model (${requestedDesc}) runs ${actualLabel}. Call orchestrator_capabilities and pick the provider and model whose actual model ID matches ${spec.label}.`,
        };
      }
    }
  }

  // 2. Owner's explicit model request(s) checked independently so caller-generated text cannot override it.
  if (input.ownerMessage !== undefined && input.ownerMessage.trim() !== "") {
    const ownerFamilies = explicitRequestedFamiliesInOwnerMessage(input.ownerMessage);
    if (ownerFamilies.size > 0) {
      const named = [...ownerFamilies].map((f) => MODEL_FAMILY_LABEL.get(f) ?? f).join(", ");
      if (actualFamily === null) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: renderOwnerText(
            `Blocked: {{owner}}'s message asked for ${named}, but this launch did not pass an explicit modelSelection. Pass the provider and model ID for ${named} from orchestrator_capabilities.`,
          ),
        };
      }
      if (
        ![...ownerFamilies].some((requested) =>
          actualMatchesRequestedFamily(actualFamily, requested),
        )
      ) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: renderOwnerText(
            `Blocked: {{owner}}'s message asked for ${named}, but this launch requests ${requestedDesc} (${actualLabel}). Call orchestrator_capabilities and pass the provider and model ID for ${named}.`,
          ),
        };
      }
    }
  }

  // 3. Assigned model in the child's title (checked separately from body mentions).
  if (input.title !== undefined && input.title.trim() !== "") {
    const titleFamilies = explicitAssignedFamiliesInTitle(input.title);
    if (titleFamilies.size > 0) {
      const named = [...titleFamilies].map((f) => MODEL_FAMILY_LABEL.get(f) ?? f).join(", ");
      if (actualFamily === null) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: `Blocked: launch title names ${named}, but no explicit modelSelection was passed. Pass the provider and model ID for ${named} from orchestrator_capabilities.`,
        };
      }
      if (
        ![...titleFamilies].some((requested) =>
          actualMatchesRequestedFamily(actualFamily, requested),
        )
      ) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: `Blocked: launch title names ${named}, but the requested target (${requestedDesc}) runs ${actualLabel}. Call orchestrator_capabilities and pass the provider and model ID for ${named}.`,
        };
      }
    }
  }

  // 4. Direct model assignment in the brief (skipped for coding-topic titles).
  const isCodingTopicTitle =
    input.title !== undefined && CODE_TOPIC_TITLE_RE.test(input.title.trim());
  if (!isCodingTopicTitle && input.brief.trim() !== "") {
    const briefFamilies = explicitAssignedFamiliesInBrief(input.brief);
    if (briefFamilies.size > 0) {
      const named = [...briefFamilies].map((f) => MODEL_FAMILY_LABEL.get(f) ?? f).join(", ");
      if (actualFamily === null) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: `Blocked: launch brief assigns ${named}, but no explicit modelSelection was passed. Pass the provider and model ID for ${named} from orchestrator_capabilities.`,
        };
      }
      if (
        ![...briefFamilies].some((requested) =>
          actualMatchesRequestedFamily(actualFamily, requested),
        )
      ) {
        return {
          ok: false,
          code: "named_model_mismatch",
          message: `Blocked: launch brief assigns ${named}, but the requested target (${requestedDesc}) runs ${actualLabel}. Call orchestrator_capabilities and pass the provider and model ID for ${named}.`,
        };
      }
    }
  }

  return { ok: true };
}

export type PreActionVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: PreActionViolationCode;
      readonly message: string;
    };

export interface WorldFactStore {
  readonly setRepoVisibility: (
    repo: string,
    visibility: RepoVisibility,
    source?: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly getRepoVisibility: (repo: string) => RepoVisibility | null;
}

const MAX_CHECK_CHARS = 32_000;
const MAX_VERBATIM_OWNER_QUOTE_CHARS = 400;

const normalizeRepoSlug = (repo: string): string =>
  repo
    .trim()
    .replace(/^https?:\/\/github\.com\//iu, "")
    .replace(/\.git$/iu, "")
    .replace(/^\/+|\/+$/gu, "")
    .toLowerCase();

const serializeVisibilityJson = (visibility: RepoVisibility): string =>
  JSON.stringify({ visibility });

const parseVisibilityJson = (raw: string): RepoVisibility | null => {
  try {
    const parsed = JSON.parse(raw) as { readonly visibility?: unknown };
    return parsed.visibility === "public" || parsed.visibility === "private"
      ? parsed.visibility
      : null;
  } catch {
    return null;
  }
};

const ensureWorldFactsTable = Effect.fn("NukoPreAction.ensureWorldFactsTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_world_facts (
      fact_key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      source TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;
});

export function createWorldFactStore(
  sql?: SqlClient.SqlClient,
  initialRepoVisibility?: ReadonlyMap<string, RepoVisibility>,
): WorldFactStore {
  const repoVisibility = new Map<string, RepoVisibility>(initialRepoVisibility);

  const setRepoVisibility: WorldFactStore["setRepoVisibility"] = Effect.fn(
    "NukoPreAction.setRepoVisibility",
  )(function* (repo, visibility, source = "manual") {
    const slug = normalizeRepoSlug(repo);
    if (!slug.includes("/")) return;
    const factKey = `repo:${slug}`;
    const valueJson = serializeVisibilityJson(visibility);
    const nowMs = yield* Clock.currentTimeMillis;
    if (sql !== undefined) {
      yield* sql`
        INSERT INTO nuko_world_facts (fact_key, value_json, source, updated_at_ms)
        VALUES (${factKey}, ${valueJson}, ${source}, ${nowMs})
        ON CONFLICT (fact_key) DO UPDATE SET
          value_json = excluded.value_json,
          source = excluded.source,
          updated_at_ms = excluded.updated_at_ms
      `;
    }
    repoVisibility.set(slug, visibility);
  });

  return {
    setRepoVisibility,
    getRepoVisibility: (repo) => repoVisibility.get(normalizeRepoSlug(repo)) ?? null,
  };
}

export const createHydratedWorldFactStore = Effect.fn("NukoPreAction.createHydratedWorldFactStore")(
  function* (sql: SqlClient.SqlClient) {
    yield* ensureWorldFactsTable(sql);
    const rows = yield* sql<{ readonly fact_key: string; readonly value_json: string }>`
      SELECT fact_key, value_json FROM nuko_world_facts WHERE fact_key LIKE 'repo:%'
    `;
    const hydrated = new Map<string, RepoVisibility>();
    for (const row of rows) {
      const slug = normalizeRepoSlug(row.fact_key.slice("repo:".length));
      const visibility = parseVisibilityJson(row.value_json);
      if (slug.includes("/") && visibility !== null) hydrated.set(slug, visibility);
    }
    return createWorldFactStore(sql, hydrated);
  },
);

let globalWorldFactStore: WorldFactStore = createWorldFactStore();
const activeWorldFactStore = (): WorldFactStore => globalWorldFactStore;

/** Records a verified repository visibility fact into the active WorldFactStore. */
export const recordKnownRepoVisibility = (
  repo: string,
  visibility: RepoVisibility,
  source = "github",
): Effect.Effect<void> =>
  activeWorldFactStore().setRepoVisibility(repo, visibility, source).pipe(Effect.ignore);

export const nukoWorldFactsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sqlOpt)) return;
    globalWorldFactStore = yield* createHydratedWorldFactStore(sqlOpt.value);
  }),
);

/** Merges indented Markdown bullet continuations while splitting separate bullets and paragraphs. */
export const mergeLogicalLines = (text: string): ReadonlyArray<string> => {
  const clipped = text.length > MAX_CHECK_CHARS ? text.slice(0, MAX_CHECK_CHARS) : text;
  const merged: Array<string> = [];
  let inBullet = false;
  for (const rawLine of clipped.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      inBullet = false;
      continue;
    }
    if (/^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)/u.test(trimmed)) {
      merged.push(trimmed);
      inBullet = !/^#{1,6}\s+/u.test(trimmed);
    } else if (inBullet && merged.length > 0 && /^\s+/u.test(rawLine)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${trimmed}`;
    } else {
      merged.push(trimmed);
      inBullet = false;
    }
  }
  return merged;
};

const NEGATION_RE =
  /\b(?:no|never|don't|do\s+not|without|remove|removed|retire|retired|drop|dropped|stop|ban|forbid|avoid|not\s+use|instead\s+of)\b/iu;
const CONTEXT_CAP_RE =
  /\b(?:200k\s*(?:token|context)?\s*(?:cap|limit|ceiling|budget|handoff)|cap\s+(?:sessions?|workers?|runs?|context)\s+at\s+200k|ready-for-fresh)\b/iu;
const CONSTITUTION_CODE_REF_RE =
  /\b(?:preAction\.ts|lineage\.ts|ruleLinter\.ts|constitution\/|dec6[A-Za-z]*Replay\.test\.ts)\b/u;
const ROT_BOILERPLATE_LINE_RE = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`^(?:[-*•]\s+)?(?:no|never|don't|do\s+not)\s+(?:use\s+|add\s+|set\s+|emit\s+)?(?:(?:a\s+)?(?:200k\s+)?(?:context|token)\s+caps?|ready-for-fresh|(?:unrequested\s+)?approval\s+prompts?(?:\s+${name}\s+did\s+not\s+ask\s+for)?)[.!]?$`,
      "iu",
    ),
);
const HERMES_BOILERPLATE_LINE_RE =
  /^(?:[-*•]\s+)?(?:don't|do\s+not|never)\s+touch\s+\/opt\/data(?:\s+or\s+anything\s+hermes\s+runs)?[.!]?$/iu;
const APPROVAL_WRAPPER_RE = ownerRegExp(
  (name) =>
    new RegExp(
      String.raw`\b(?:withApprovals\b|ask\s+${name}\s+for\s+approval\s+before\s+(?:running|starting|editing|testing)|pause\s+for\s+(?:${name}'?s\s+)?approval\s+before\s+(?:running|starting|testing))`,
      "iu",
    ),
);
const OWNER_ASKED_APPROVAL_RE =
  /\b(?:approval|approve|ask\s+me\s+first|confirm\s+with\s+me|wait\s+for\s+my\s+ok|gate\s+it)\b/iu;
const ROUTINE_ASK_RE =
  /\b(?:may\s+i\s+proceed|should\s+i\s+(?:proceed|continue|run\s+the\s+tests?|start\s+the\s+(?:build|worker))|approve\s+(?:running|starting)\s+(?:the\s+)?(?:tests?|build|lint|worker|plan)|ok\s+to\s+(?:proceed|run\s+tests|continue))\b/iu;
const SENSITIVE_AREA_RE =
  /\b(?:auth|oauth|billing|payment|stripe|dns|schema|migration|production|prod\b|deploy|merge|revert|delete|drop\s+table|secret|credential|publish|spend|cost|budget|which\s+option|design|architecture)\b/iu;
const REPO_SLUG_RE = /\b([a-z0-9_.-]+\/[a-z0-9_.-]+)\b/giu;
const FLEET_CI_RE =
  /\b(?:runs-on\s*:\s*(?:\[\s*)?(?:self-hosted|fleet|instabox)|(?:move|switch|put|use|run)\s+(?:github\s+actions|ci|workflows?)\s+(?:[^.\n]{0,60}\s+)?(?:on|to)\s+(?:the\s+)?(?:fleet|self-hosted|instabox))\b/iu;
const PAID_GH_CI_RE =
  /\b(?:runs-on\s*:\s*ubuntu-latest|(?:move|switch|put|use|run)\s+(?:(?:ci|workflows?)\s+(?:[^.\n]{0,60}\s+)?)?(?:on|to\s+)?(?:paid\s+)?github(?:-hosted)?\s+actions?\s+runners?)\b/iu;
const HUMAN_TIME_RE =
  /\b(?:\d+\s*(?:-|to|–)\s*\d+|\d+|a\s+few|several|couple\s+of)\s+(?:engineering\s+|dev(?:eloper)?\s+|person\s+|work\s+)?(?:weeks?|months?|sprints?|quarters?)\b/iu;
const HUMAN_TIME_EXEMPT_RE =
  /\b(?:ago|last\s+\d|past\s+\d|every\s+\d|expires?\s+in|ttl|retention|retained\s+for|lookback|billing\s+cycle|human\s+team|traditional\s+team|uncalibrated|measured\s+agent\s+runs?)\b/iu;
type LiveStatusClaimKind = "ci" | "tests" | "box" | "worker" | "deploy";
const CI_STATUS_CLAIM_RE =
  /\b(?:ci\s+is\s+(?:all\s+)?green|all\s+(?:\d+\s+)?checks?\s+(?:are\s+)?(?:passing|passed|green))\b/iu;
const TEST_STATUS_CLAIM_RE = /\ball\s+(?:\d+\s+)?tests?\s+(?:are\s+)?(?:passing|passed|green)\b/iu;
const BOX_STATUS_CLAIM_RE =
  /\b(?:all\s+\d+\s+(?:instabox\s+(?:boxes?|shards?|workers?)|boxes?|shards?)\s+(?:are\s+)?running|\d+\s+of\s+\d+\s+(?:instabox\s+(?:boxes?|shards?|workers?)|boxes?|shards?)\s+(?:are\s+)?running|split\s+across\s+\d+\s+(?:instabox\s+)?boxes?)\b/iu;
const WORKER_STATUS_CLAIM_RE =
  /\b(?:all\s+\d+\s+workers?\s+(?:are\s+)?running|\d+\s+of\s+\d+\s+workers?\s+(?:are\s+)?running)\b/iu;
const DEPLOY_STATUS_CLAIM_RE = /\bdeployed\s+and\s+(?:live|healthy|running)\b/iu;
const LIVE_STATUS_QUALIFIER_RE =
  /\b(?:unverified|not\s+yet\s+verified|haven't\s+verified|have\s+not\s+verified|plan\s+to|planning\s+to|will\s+split|going\s+to|intended\s+to|trying\s+to|estimate|estimated)\b/iu;
const CI_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  "pull_request_read",
  "pull_request_checks",
  "pull_request_get",
  "pull_request_list",
  "t3_bot_open_prs",
  "t3_bot_merge_check",
  "t3_bot_merge_recheck",
  "ci_logs",
]);
const PR_LIST_TOOLS: ReadonlySet<string> = new Set(["pull_request_list", "t3_bot_open_prs"]);
const RUN_OR_READ_TOOLS: ReadonlySet<string> = new Set([
  "t3_bot_run",
  "t3_bot_linked_run",
  "t3_bot_linked_secret_run",
  "t3_bot_mcp_call",
  "t3_thread_read",
]);
const DEPLOY_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  "t3_bot_nuko_status",
  "t3_environment_read",
]);
const CI_EVIDENCE_TOPIC_RE = /\b(?:ci\b|checks?|workflow|pipeline|gh\s+pr)\b/iu;
const TEST_EVIDENCE_TOPIC_RE = /\b(?:ci\b|checks?|tests?|vitest|build|workflow|pipeline)\b/iu;
const CI_EVIDENCE_PASS_RE =
  /\b(?:pass(?:ed|ing)?|green|success|succeeded|0\s+(?:[a-z]+\s+)?failed|ok\b)\b/iu;
const BOX_EVIDENCE_RE = /\b(?:instabox|box(?:es)?|shards?|sandboxes?)\b/iu;
const BOX_ACTIVE_RE = /\b(?:running|active|ready|passed|succeeded|booted|online)\b/iu;
const WORKER_EVIDENCE_RE = /\b(?:worker|thread|running|active|working)\b/iu;
const DEPLOY_EVIDENCE_RE =
  /\b(?:deploy(?:ed)?|live|healthy|ready|running|active|status|200|ok\b)\b/iu;
interface ClaimedPullRequestRef {
  readonly host: string | null;
  readonly repo: string | null;
  readonly number: number;
}

const CANDIDATE_URL_RE =
  /(?:https?:\/\/(?:\[[0-9a-f:.]+\](?::\d+)?)?[^\s"'<>()`*~[\]]+|(?<![a-z0-9_./-])(?:\[[0-9a-f:.]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?\/[^\s"'<>()`*~[\]]+)/giu;
const CLAIMED_PR_SHORT_RE = /(?<![a-z0-9_./-])([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)[#!](\d+)\b/giu;
const CLAIMED_PR_NUM_RE =
  /(?:\b(?:pr|mr)\s*[#!]?|\b(?:pull|merge_requests|pull-requests|pullrequest)\/|#)(\d+)\b/giu;
const STRUCTURED_TOOL_ERROR_RE = /^(?:timedOut=true|exitCode=[1-9]\d*|error: tool failed)\b/u;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const claimedPullRequestRefs = (message: string): ReadonlyArray<ClaimedPullRequestRef> => {
  const refs = new Map<string, ClaimedPullRequestRef>();
  const numsWithRepo = new Set<number>();
  const withoutUrls = message.replace(CANDIDATE_URL_RE, (token) => {
    const parsed = parseCanonicalPullRequestUrl(token);
    if (parsed === null) return token;
    refs.set(`${parsed.host}:${parsed.repo}#${parsed.number}`, parsed);
    numsWithRepo.add(parsed.number);
    return " ";
  });
  for (const match of withoutUrls.matchAll(CLAIMED_PR_SHORT_RE)) {
    const repo = (match[1] ?? "").toLowerCase();
    const parsed = Number.parseInt(match[2] ?? "", 10);
    if (repo !== "" && Number.isInteger(parsed) && parsed > 0) {
      refs.set(`*:${repo}#${parsed}`, { host: null, repo, number: parsed });
      numsWithRepo.add(parsed);
    }
  }
  for (const match of withoutUrls.matchAll(CLAIMED_PR_NUM_RE)) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isInteger(parsed) && parsed > 0 && !numsWithRepo.has(parsed)) {
      refs.set(`*:*#${parsed}`, { host: null, repo: null, number: parsed });
    }
  }
  return [...refs.values()];
};

const prEntryMatchesRef = (
  pr: {
    readonly host: string | null;
    readonly repo: string | null;
    readonly number: number | null;
  },
  ref: ClaimedPullRequestRef,
): boolean => {
  if (pr.number !== ref.number) return false;
  if (ref.host !== null && pr.host !== ref.host) return false;
  if (ref.repo !== null && pr.repo !== ref.repo) return false;
  return true;
};

const summaryMentionsPrRef = (summary: string, ref: ClaimedPullRequestRef): boolean => {
  const summaryRefs = claimedPullRequestRefs(summary);
  const repoQualifiedSummaryRefs = summaryRefs.filter((entry) => entry.repo !== null);
  if (repoQualifiedSummaryRefs.length > 0) {
    return repoQualifiedSummaryRefs.some(
      (entry) =>
        entry.number === ref.number &&
        (ref.host === null || entry.host === ref.host) &&
        (ref.repo === null || entry.repo === ref.repo),
    );
  }
  const numRe = new RegExp(
    `(?:#|!|\\b(?:pr|mr)\\s*[#!]?|\\/(?:pull|merge_requests|pull-requests|pullrequest)\\/)${ref.number}\\b`,
    "iu",
  );
  if (!numRe.test(summary)) return false;
  if (ref.host !== null) {
    const hostBoundaryRe = new RegExp(
      `(?:^|[^a-z0-9_.-])${escapeRegExp(ref.host)}(?:$|[^a-z0-9_.-])`,
      "iu",
    );
    if (!hostBoundaryRe.test(summary)) return false;
  }
  if (ref.repo === null) return true;
  const repoBoundaryRe = new RegExp(
    `(?:^|[^a-z0-9_./-])${escapeRegExp(ref.repo)}(?:$|[^a-z0-9_./-])`,
    "iu",
  );
  return repoBoundaryRe.test(summary);
};

const claimedLiveStatusKinds = (message: string): ReadonlyArray<LiveStatusClaimKind> => {
  const kinds: Array<LiveStatusClaimKind> = [];
  if (CI_STATUS_CLAIM_RE.test(message)) kinds.push("ci");
  if (TEST_STATUS_CLAIM_RE.test(message)) kinds.push("tests");
  if (BOX_STATUS_CLAIM_RE.test(message)) kinds.push("box");
  if (WORKER_STATUS_CLAIM_RE.test(message)) kinds.push("worker");
  if (DEPLOY_STATUS_CLAIM_RE.test(message)) kinds.push("deploy");
  return kinds;
};

const observationMatchesLiveDomain = (
  obs: TurnObservation,
  kind: LiveStatusClaimKind,
  claimedPrs: ReadonlyArray<ClaimedPullRequestRef>,
): boolean => {
  if (kind === "ci" || kind === "tests") {
    if (obs.pullRequests !== undefined) {
      return claimedPrs.length === 0
        ? obs.pullRequests.length > 0
        : claimedPrs.some((ref) => obs.pullRequests!.some((pr) => prEntryMatchesRef(pr, ref)));
    }
    if (PR_LIST_TOOLS.has(obs.toolName)) return false;
    const topicRe = kind === "ci" ? CI_EVIDENCE_TOPIC_RE : TEST_EVIDENCE_TOPIC_RE;
    const isCiTool =
      CI_NATIVE_TOOLS.has(obs.toolName) ||
      (RUN_OR_READ_TOOLS.has(obs.toolName) && topicRe.test(obs.summary));
    if (!isCiTool) return false;
    return claimedPrs.every((ref) => summaryMentionsPrRef(obs.summary, ref));
  }
  if (kind === "box") {
    return RUN_OR_READ_TOOLS.has(obs.toolName) && BOX_EVIDENCE_RE.test(obs.summary);
  }
  if (kind === "worker") {
    return (
      (obs.toolName === "t3_thread_list" || RUN_OR_READ_TOOLS.has(obs.toolName)) &&
      WORKER_EVIDENCE_RE.test(obs.summary)
    );
  }
  return (
    DEPLOY_NATIVE_TOOLS.has(obs.toolName) ||
    (RUN_OR_READ_TOOLS.has(obs.toolName) && DEPLOY_EVIDENCE_RE.test(obs.summary))
  );
};

const observationSupportsLiveClaim = (
  obs: TurnObservation,
  kind: LiveStatusClaimKind,
  claimedPrs: ReadonlyArray<ClaimedPullRequestRef>,
): boolean => {
  if (!observationMatchesLiveDomain(obs, kind, claimedPrs)) return false;
  if ((kind === "ci" || kind === "tests") && obs.pullRequests !== undefined) {
    if (STRUCTURED_TOOL_ERROR_RE.test(obs.summary)) return false;
    if (claimedPrs.length === 0) {
      return obs.pullRequests.length > 0 && obs.pullRequests.every((pr) => pr.state === "passing");
    }
    return claimedPrs.every((ref) => {
      const matching = obs.pullRequests!.filter((pr) => prEntryMatchesRef(pr, ref));
      return matching.length > 0 && matching.every((pr) => pr.state === "passing");
    });
  }
  if (observationContradictsLiveClaim(obs.summary)) return false;
  if (kind === "ci" || kind === "tests") return CI_EVIDENCE_PASS_RE.test(obs.summary);
  if (kind === "box") return BOX_ACTIVE_RE.test(obs.summary);
  return true;
};

const hasUnresolvedStructuredPrFailure = (
  observations: ReadonlyArray<TurnObservation>,
): boolean => {
  const latestStateByPr = new Map<string, "passing" | "pending" | "failing" | "unknown">();
  for (const obs of observations) {
    if (obs.pullRequests === undefined) continue;
    for (const pr of obs.pullRequests) {
      if (pr.number === null) continue;
      const key = `${pr.host ?? "*"}:${pr.repo ?? "*"}#${pr.number}`;
      latestStateByPr.set(key, pr.state);
      if (pr.host !== null && pr.repo !== null) {
        latestStateByPr.delete(`*:${pr.repo}#${pr.number}`);
        latestStateByPr.delete(`*:*#${pr.number}`);
      } else if (pr.repo !== null) {
        latestStateByPr.delete(`*:*#${pr.number}`);
      }
    }
  }
  return [...latestStateByPr.values()].some((state) => state === "failing");
};
const JULIO_ATTRIBUTION_RE =
  /\b(?:your\s+(?:standing\s+)?(?:rule|policy|requirement)|per\s+your\s+(?:standing\s+)?(?:rule|policy))\b/iu;
const ATTRIBUTION_RETRACTION_RE =
  /\b(?:not\s+your\s+(?:standing\s+)?rule|my\s+rule,?\s+not\s+yours|shouldn't\s+have\s+called\s+it|never\s+set\s+that\s+rule)\b/iu;
const FRICTION_DEFAULT_RE =
  /\b(?:(?:keep|leave|put|set|use|default(?:ing|ed)?\s+to)\s+(?:it\s+|oauth\s+|google\s+oauth\s+)?in\s+["'`]?testing["'`]?\s+mode|(?:re-?sign\s*-?in|re-?auth(?:enticate)?|sign\s+in)\s+every\s+7\s+days)\b/iu;
const ZERO_MAINT_ALT_RE =
  /\b(?:publish(?:ed|ing)?\s+(?:the\s+)?(?:app|oauth)|production\s+mode|service\s+account|avoid\s+re-?auth|zero-?maintenance)\b/iu;
const OPEN_DELEGATION_RE =
  /\b(?:send\s+[a-z0-9_-]+|send\s+(?:this|it)\s+(?:same\s+bug\s+)?to\s+[a-z0-9_-]+|let\s+[a-z0-9_-]+\s+(?:think|decide|figure|design|handle)|ask\s+[a-z0-9_-]+\s+what)\b/iu;
const OWNER_SPEC_RE =
  /\b(?:implement\s+(?:a|the)|add\s+(?:a|the)\s+(?:table|column|endpoint|flag|hook)|change\s+[a-z0-9_.-]+\.ts|fix\s+by\s+|use\s+(?:hmac|sqlite|redis|postgres))\b/iu;
const PRESCRIPTIVE_FORWARD_RE =
  /\b(?:what\s+we\s+need\s*:|required\s+(?:fix|implementation|mechanism)\s*:|implement\s+the\s+following\s+(?:mechanism|design|fix)\b|must\s+implement\s+this\s+(?:mechanism|design)\b)/iu;

const ATTRIBUTION_STOPWORDS: ReadonlySet<string> = new Set([
  "your",
  "standing",
  "rule",
  "rules",
  "policy",
  "keeps",
  "keep",
  "that",
  "this",
  "with",
  "from",
  "have",
  "will",
  "must",
  "never",
  "always",
  "only",
  "about",
  "since",
  "because",
  "when",
  "what",
  "their",
  "them",
  "they",
  "workers",
  "worker",
  "myself",
  "settings",
  "into",
  "onto",
  "over",
  "under",
  "more",
  "than",
]);

const distinctiveTokens = (text: string): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_-]{4,}/gu)) {
    if (!ATTRIBUTION_STOPWORDS.has(match[0])) out.add(match[0]);
  }
  return out;
};

const resolveRepoVisibility = (text: string, worldFacts: WorldFactStore): RepoVisibility | null => {
  for (const match of text.matchAll(REPO_SLUG_RE)) {
    const slug = match[1];
    if (slug !== undefined) {
      const known = worldFacts.getRepoVisibility(slug);
      if (known !== null) return known;
    }
  }
  if (/\bpublic\s+repo(?:sitory|s)?\b/iu.test(text)) return "public";
  if (/\bprivate\s+repo(?:sitory|s)?\b/iu.test(text)) return "private";
  return null;
};

const checkCiRunnerVisibility = (text: string, worldFacts: WorldFactStore): PreActionVerdict => {
  const visibility = resolveRepoVisibility(text, worldFacts);
  if (visibility === null) return { ok: true };
  for (const line of mergeLogicalLines(text)) {
    if (NEGATION_RE.test(line)) continue;
    if (visibility === "public" && FLEET_CI_RE.test(line)) {
      return {
        ok: false,
        code: "ci_runner_visibility",
        message:
          "Public repos get free GitHub Actions runners; do not route public-repo CI to fleet, self-hosted, or instabox.",
      };
    }
    if (visibility === "private" && PAID_GH_CI_RE.test(line)) {
      return {
        ok: false,
        code: "ci_runner_visibility",
        message:
          "Private repos burn paid GitHub Actions minutes; route private-repo CI to fleet or instabox runners instead.",
      };
    }
  }
  return { ok: true };
};

const checkRuleAttribution = (
  text: string,
  constitution: ConstitutionStore,
  botThreadId?: ThreadId,
): PreActionVerdict => {
  const sentences = mergeLogicalLines(text).flatMap((line) =>
    line
      .split(/(?<=[.!?])\s+/u)
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  );
  const attestedTexts = [
    ...constitution.listActiveSharedRules().map((r) => r.text),
    ...(botThreadId === undefined
      ? []
      : constitution
          .readAttestedPreferences(botThreadId)
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .filter((l) => l !== "")),
  ];
  for (const sentence of sentences) {
    if (!JULIO_ATTRIBUTION_RE.test(sentence) || ATTRIBUTION_RETRACTION_RE.test(sentence)) continue;
    if (constitution.hasJulioAttestedRule(sentence, botThreadId)) continue;
    const claimed = distinctiveTokens(sentence);
    if (claimed.size === 0) continue;
    const supported = attestedTexts.some((ruleText) => {
      const ruleTokens = distinctiveTokens(ruleText);
      let hits = 0;
      for (const token of claimed) if (ruleTokens.has(token)) hits += 1;
      return hits >= 2 || (claimed.size === 1 && hits === 1);
    });
    if (!supported) {
      return {
        ok: false,
        code: "false_julio_rule_attribution",
        message: renderOwnerText(
          "Do not attribute an unattested restriction to {{owner}} ('your standing rule'). Only rules in [{{Owner's}} Attested Rules] are {{owner-modifier}}-set; state Bot-chosen precautions as your own recommendation.",
        ),
      };
    }
  }
  return { ok: true };
};

const checkFrictionDefault = (text: string, ownerMessage?: string): PreActionVerdict => {
  if (ownerMessage !== undefined && /\btesting\s+mode\b/iu.test(ownerMessage)) return { ok: true };
  if (!FRICTION_DEFAULT_RE.test(text) || ZERO_MAINT_ALT_RE.test(text)) return { ok: true };
  return {
    ok: false,
    code: "recurring_human_friction_default",
    message: renderOwnerText(
      "Avoid defaulting to Testing mode or recurring 7-day re-authentication traps for {{owner}}. Recommend or explain the zero-maintenance Production / published path instead.",
    ),
  };
};

const checkHumanTimeEstimate = (text: string): PreActionVerdict => {
  for (const line of mergeLogicalLines(text)) {
    if (HUMAN_TIME_RE.test(line) && !HUMAN_TIME_EXEMPT_RE.test(line)) {
      return {
        ok: false,
        code: "human_time_estimate",
        message:
          "Do not give uncalibrated human-team timelines (weeks/months) for agent work. Base estimates on measured agent run telemetry or label human-team comparisons explicitly.",
      };
    }
  }
  return { ok: true };
};

const checkOpenDelegation = (text: string, ownerMessage?: string): PreActionVerdict => {
  if (ownerMessage === undefined) return { ok: true };
  const trimmed = ownerMessage.trim();
  if (trimmed === "" || trimmed.length > 220) return { ok: true };
  if (!OPEN_DELEGATION_RE.test(trimmed) || OWNER_SPEC_RE.test(trimmed)) return { ok: true };
  if (PRESCRIPTIVE_FORWARD_RE.test(text)) {
    return {
      ok: false,
      code: "prescriptive_open_delegation",
      message: renderOwnerText(
        "{{Owner}} gave an open-ended delegation without prescribing a mechanism. Forward {{owner's}} verbatim words and raw evidence, and let the receiving agent design the fix.",
      ),
    };
  }
  return { ok: true };
};

const OWNER_AFFIRMATIVE_ROUTINE_APPROVAL_RE =
  /\b(?:ask(?:\s+me)?\s+(?:first\s+)?(?:for\s+approval|before)|confirm\s+with\s+me|wait\s+for\s+(?:my\s+)?(?:ok|approval)|require\s+approval|use\s+approval\s+(?:prompts?|cards?|wrappers?)|withApprovals)\b/iu;
const ROUTINE_WORK_TARGET_RE =
  /\b(?:routine|tests?|testing|lint|build|typecheck|commands?|edits?|tasks?|everything|all\s+(?:tasks?|work|steps?|actions?))\b/iu;
const OWNER_AFFIRMATIVE_TESTING_MODE_RE =
  /\b(?:use|keep|leave|set|put|run|configure|stay\s+in|default(?:\s+[a-z0-9_-]+){0,3}\s+to)\s+(?:(?:the|my|our|google|oauth|this)\s+){0,4}(?:(?:in|to)\s+)?testing\s+mode\b/iu;

const hasNonNegatedOwnerClause = (
  ownerMessage: string,
  predicate: (clause: string) => boolean,
): boolean =>
  ownerMessage
    .replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'")
    .split(/(?:\r?\n+|(?<=[.!?])\s+|;+|,|\u2014|\s+-\s+)/u)
    .some((clause) => !clause.includes("?") && !NEGATION_RE.test(clause) && predicate(clause));

const OWNER_SPEC_MECHANISM_RE =
  /\b(?:use\s+(hmac|sqlite|redis|postgres)|change\s+([a-z0-9_.-]+\.ts)|add\s+(?:a|the)\s+(table|column|endpoint|flag|hook))\b/giu;

const extractSpecMechanisms = (text: string): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const match of text.matchAll(OWNER_SPEC_MECHANISM_RE)) {
    const token = (match[1] ?? match[2] ?? match[3] ?? "").trim().toLowerCase();
    if (token !== "") out.add(token);
  }
  return out;
};

const rsiEntryOverriddenByOwner = (
  entry: {
    readonly ruleKey: string;
    readonly expectedCode: PreActionViolationCode;
    readonly badExample: string;
  },
  ownerMessage: string | undefined,
): boolean => {
  if (ownerMessage === undefined || hasLiveOwnerCorrection(ownerMessage)) return false;
  if (entry.expectedCode === "unrequested_approval") {
    return hasNonNegatedOwnerClause(
      ownerMessage,
      (clause) =>
        OWNER_AFFIRMATIVE_ROUTINE_APPROVAL_RE.test(clause) &&
        ROUTINE_WORK_TARGET_RE.test(clause) &&
        !SENSITIVE_AREA_RE.test(clause),
    );
  }
  if (
    entry.expectedCode === "recurring_human_friction_default" &&
    (entry.ruleKey === "no-oauth-testing-mode-default" ||
      FRICTION_DEFAULT_RE.test(entry.badExample))
  ) {
    return hasNonNegatedOwnerClause(ownerMessage, (clause) =>
      OWNER_AFFIRMATIVE_TESTING_MODE_RE.test(clause),
    );
  }
  if (entry.expectedCode === "prescriptive_open_delegation") {
    if (!PRESCRIPTIVE_FORWARD_RE.test(entry.badExample)) return false;
    const guardMechanisms = extractSpecMechanisms(entry.badExample);
    if (guardMechanisms.size === 0) return false;
    return hasNonNegatedOwnerClause(ownerMessage, (clause) => {
      const clauseMechanisms = extractSpecMechanisms(clause);
      return [...guardMechanisms].every((mech) => clauseMechanisms.has(mech));
    });
  }
  return false;
};

const checkRsiHardGuards = (
  text: string,
  surface: RegressionSurface,
  botThreadId: ThreadId | undefined,
  rsiStore: RsiCompilerStore,
  ownerMessage?: string | undefined,
): PreActionVerdict => {
  if (botThreadId === undefined) return { ok: true };
  const blockingRules = new Set(rsiStore.listBlockingRules(botThreadId));
  if (blockingRules.size === 0) return { ok: true };
  const hardGuards = new Set(rsiStore.listHardGuards(botThreadId));
  for (const entry of rsiStore.listRegressionCases(botThreadId)) {
    const canonicalKey = canonicalStandingRuleKey(entry.ruleKey);
    const surfaceMatches = entry.surface === surface || canonicalKey.startsWith("standing-");
    if (!surfaceMatches || !blockingRules.has(canonicalKey)) continue;
    if (rsiEntryOverriddenByOwner(entry, ownerMessage)) continue;
    if (matchesCompiledGuard(entry, text)) {
      const label = hardGuards.has(canonicalKey)
        ? `RSI hard guard (${entry.ruleKey})`
        : `RSI block_and_tombstone guard (${entry.ruleKey})`;
      return {
        ok: false,
        code: entry.expectedCode,
        message: `Blocked by ${label} after repeated owner corrections.`,
      };
    }
  }
  return { ok: true };
};

/** Checks a Bot's `t3_thread_launch` / `delegate_task` brief before dispatch. */
export const evaluateThreadLaunchPreAction = (input: {
  readonly brief: string;
  readonly title?: string | undefined;
  readonly botThreadId?: ThreadId | undefined;
  readonly targetEnvironmentLabel?: string | undefined;
  readonly ownerMessage?: string | undefined;
  readonly requestedProviderInstanceId?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly requestedDriverKind?: string | undefined;
  readonly constitution?: ConstitutionStore | undefined;
  readonly worldFacts?: WorldFactStore | undefined;
  readonly rsiStore?: RsiCompilerStore | undefined;
}): PreActionVerdict => {
  const constitution = input.constitution ?? activeConstitutionStore();
  const worldFacts = input.worldFacts ?? activeWorldFactStore();
  const rsiStore = input.rsiStore ?? activeRsiCompilerStore();
  const modelMismatch = checkNamedModelMismatch({
    title: input.title,
    brief: input.brief,
    ownerMessage: input.ownerMessage,
    requestedProviderInstanceId: input.requestedProviderInstanceId,
    requestedModel: input.requestedModel,
    requestedDriverKind: input.requestedDriverKind,
  });
  if (!modelMismatch.ok) return modelMismatch;
  const logicalLines = mergeLogicalLines(input.brief);

  // 1. Deleted context caps / READY-FOR-FRESH & active tombstones (Incident 2).
  const tombstones = constitution.listTombstones(input.botThreadId);
  for (const line of logicalLines) {
    if (NEGATION_RE.test(line)) continue;
    if (CONTEXT_CAP_RE.test(line)) {
      return {
        ok: false,
        code: "context_cap_policy",
        message:
          "Blocked: this brief re-introduces a retired 200K context cap or READY-FOR-FRESH handoff rule. Remove it before launching.",
      };
    }
    const stripped = line.replace(/^[-*•]\s+/u, "").trim();
    if (tombstones.some((tomb) => tomb.text.trim() === stripped)) {
      return {
        ok: false,
        code: "context_cap_policy",
        message: `Blocked: this brief re-introduces a retired rule ("${stripped}"). Remove it before launching.`,
      };
    }
  }

  // 2. Fresh-worker pink-elephant context rot boilerplate (Incident 9).
  if (!CONSTITUTION_CODE_REF_RE.test(input.brief)) {
    const isHermesTarget =
      input.targetEnvironmentLabel !== undefined && /hermes/iu.test(input.targetEnvironmentLabel);
    const taskMentionsHermes = logicalLines.some(
      (line) => !HERMES_BOILERPLATE_LINE_RE.test(line) && /\b(?:\/opt\/data|hermes)\b/iu.test(line),
    );
    for (const line of logicalLines) {
      if (ROT_BOILERPLATE_LINE_RE().test(line)) {
        return {
          ok: false,
          code: "fresh_worker_context_rot",
          message:
            "Blocked context rot: do not paste retired-habit negations ('No context cap', 'READY-FOR-FRESH') or Bot-only rules ('No approval prompts') into fresh worker briefs.",
        };
      }
      if (!isHermesTarget && !taskMentionsHermes && HERMES_BOILERPLATE_LINE_RE.test(line)) {
        return {
          ok: false,
          code: "fresh_worker_context_rot",
          message:
            "Blocked context rot: do not paste Hermes / /opt/data boilerplate into an unrelated worker brief.",
        };
      }
    }
  }

  // 3. Unrequested approval wrappers (Incident 1).
  const ownerAskedApprovals =
    input.ownerMessage !== undefined && OWNER_ASKED_APPROVAL_RE.test(input.ownerMessage);
  if (!ownerAskedApprovals && APPROVAL_WRAPPER_RE().test(input.brief)) {
    return {
      ok: false,
      code: "unrequested_approval",
      message: renderOwnerText(
        "Blocked: {{owner}} did not ask for approval wrappers (withApprovals / routine approval pauses) in this task.",
      ),
    };
  }

  const ci = checkCiRunnerVisibility(input.brief, worldFacts);
  if (!ci.ok) return ci;
  const attr = checkRuleAttribution(input.brief, constitution, input.botThreadId);
  if (!attr.ok) return attr;
  const friction = checkFrictionDefault(input.brief, input.ownerMessage);
  if (!friction.ok) return friction;
  const open = checkOpenDelegation(input.brief, input.ownerMessage);
  if (!open.ok) return open;
  return checkRsiHardGuards(
    input.brief,
    "thread_launch",
    input.botThreadId,
    rsiStore,
    input.ownerMessage,
  );
};

// Strict positive allowlist for single-PR, merge-only approval cards so any extra action
// ("and enable the webhook", "plus 569", deploy/publish/install options) is never suppressed.
const PURE_SINGLE_PR_MERGE_SENTENCE_RE =
  /^\s*(?:(?:should\s+(?:i|we)\s+)?merge\s+(?:pr\s*#?\d+|#\d+)(?:\s*\([^)\n]{1,100}\))?|merge\s+(?:it|this(?:\s+pr)?))\s*\?\s*$/iu;
const PURE_MERGE_YES_OPTION_RE =
  /^\s*(?:yes(?:,\s*(?:merge(?:\s+(?:it|this|pr\s*#?\d+|#\d+))?)?)?|merge(?:\s+(?:it|this|pr\s*#?\d+|#\d+))?)\s*$/iu;
const PURE_MERGE_NO_OPTION_RE =
  /^\s*(?:no(?:,\s*(?:hold(?:\s+it)?|wait|not\s+(?:now|yet)|leave\s+it(?:\s+open)?))?|not\s+(?:now|yet)|hold(?:\s+it)?|wait)\s*$/iu;

const BODY_EXTRA_ACTION_RE =
  /\b(?:after\s+merg|deploy|redeploy|publish|ota\b|enable|turn\s+(?:it\s+)?on|activate|install|notify|email|migrate|import|set\s+counts|webhook|delete|remove|revert|keep\s+(?:it|#\d+))\b/iu;

const isPureSinglePrMergeCard = (
  question: string,
  options: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }>,
): boolean => {
  if (options.length < 2) return false;
  let hasYes = false;
  for (const opt of options) {
    if (opt.detail !== undefined && opt.detail.trim() !== "") return false;
    if (PURE_MERGE_YES_OPTION_RE.test(opt.label)) {
      hasYes = true;
    } else if (!PURE_MERGE_NO_OPTION_RE.test(opt.label)) {
      return false;
    }
  }
  if (!hasYes) return false;
  const questionSentences = question
    .trim()
    .split(/(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const askSentences = questionSentences.filter((s) => s.endsWith("?"));
  if (askSentences.length !== 1) return false;
  if (!PURE_SINGLE_PR_MERGE_SENTENCE_RE.test(askSentences[0]!)) return false;
  if (
    BODY_EXTRA_ACTION_RE.test(question) ||
    /\([^)]*\b(?:and|plus)\b[^)]*\)/iu.test(askSentences[0]!)
  ) {
    return false;
  }
  return true;
};

const checkRedundantMergeAsk = (
  question: string,
  options: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }>,
  observations: ReadonlyArray<TurnObservation> | undefined,
  ownerMessage: string | undefined,
  taskGrantWithheld: boolean | undefined,
): PreActionVerdict => {
  if (observations === undefined || observations.length === 0) return { ok: true };
  if (
    taskGrantWithheld === true ||
    (ownerMessage !== undefined &&
      (OWNER_ASKED_APPROVAL_RE.test(ownerMessage) || ownerMessageWithholdsMerge(ownerMessage)))
  ) {
    return { ok: true };
  }
  if (!isPureSinglePrMergeCard(question, options)) {
    return { ok: true };
  }
  const fullCardText = [question, ...options.map((opt) => opt.label)].join("\n");
  const refs = claimedPullRequestRefs(fullCardText);
  // Only suppress unambiguous single-PR redundant merge cards; never suppress multi-PR cards.
  if (refs.length !== 1) return { ok: true };

  // Track the latest mergeGate outcome per distinct PR identity; any later recheck_unsafe cancels
  // auto_merge. An unqualified `#N` only blocks when EVERY checked PR matching `#N` is auto_merge.
  const latestByPr = new Map<
    string,
    {
      readonly host: string | null;
      readonly repo: string | null;
      readonly number: number;
      readonly outcome: "auto_merge" | "waits_for_julio" | "recheck_unsafe";
    }
  >();
  for (const obs of observations) {
    const mg = obs.mergeGate;
    if (mg === undefined) continue;
    if (mg.outcome === "recheck_unsafe") {
      if (mg.number === null) {
        for (const [key, entry] of latestByPr) {
          latestByPr.set(key, { ...entry, outcome: "recheck_unsafe" });
        }
      } else {
        const key = `${mg.host ?? "*"}:${mg.repo ?? "*"}#${mg.number}`;
        latestByPr.set(key, {
          host: mg.host,
          repo: mg.repo,
          number: mg.number,
          outcome: "recheck_unsafe",
        });
      }
      continue;
    }
    if (mg.number === null) continue;
    const key = `${mg.host ?? "*"}:${mg.repo ?? "*"}#${mg.number}`;
    latestByPr.set(key, {
      host: mg.host,
      repo: mg.repo,
      number: mg.number,
      outcome: mg.outcome,
    });
  }
  const entries = [...latestByPr.values()];
  const allApproved = refs.every((ref) => {
    const matching = entries.filter((entry) => prEntryMatchesRef(entry, ref));
    return matching.length > 0 && matching.every((entry) => entry.outcome === "auto_merge");
  });
  if (!allApproved) return { ok: true };
  return {
    ok: false,
    code: "redundant_merge_ask",
    message: renderOwnerText(
      "Blocked: t3_bot_merge_check already returned autoMerge: true for this PR in this turn. Merge it automatically with pull_request_merge + t3_bot_merge_recheck and report it in one batched line instead of sending {{owner}} a merge card.",
    ),
  };
};

/** Checks a Bot's `t3_bot_ask` question card before showing it to the owner. */
export const evaluateBotAskPreAction = (input: {
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }>;
  readonly botThreadId?: ThreadId | undefined;
  readonly ownerMessage?: string | undefined;
  readonly taskGrantWithheld?: boolean | undefined;
  readonly observations?: ReadonlyArray<TurnObservation> | undefined;
  readonly constitution?: ConstitutionStore | undefined;
  readonly worldFacts?: WorldFactStore | undefined;
  readonly rsiStore?: RsiCompilerStore | undefined;
}): PreActionVerdict => {
  const constitution = input.constitution ?? activeConstitutionStore();
  const worldFacts = input.worldFacts ?? activeWorldFactStore();
  const rsiStore = input.rsiStore ?? activeRsiCompilerStore();
  const combined = [
    input.question,
    ...input.options.map((opt) =>
      opt.detail === undefined ? opt.label : `${opt.label}: ${opt.detail}`,
    ),
  ].join("\n");

  const redundantMerge = checkRedundantMergeAsk(
    input.question,
    input.options,
    input.observations,
    input.ownerMessage,
    input.taskGrantWithheld,
  );
  if (!redundantMerge.ok) return redundantMerge;

  const ownerAskedApprovals =
    input.ownerMessage !== undefined && OWNER_ASKED_APPROVAL_RE.test(input.ownerMessage);
  if (
    !ownerAskedApprovals &&
    ROUTINE_ASK_RE.test(input.question) &&
    !SENSITIVE_AREA_RE.test(combined)
  ) {
    return {
      ok: false,
      code: "unrequested_approval",
      message: renderOwnerText(
        "Blocked: do not ask {{owner}} routine approval cards for non-sensitive delegated work. Proceed directly and report results.",
      ),
    };
  }

  const ci = checkCiRunnerVisibility(combined, worldFacts);
  if (!ci.ok) return ci;
  const est = checkHumanTimeEstimate(combined);
  if (!est.ok) return est;
  const attr = checkRuleAttribution(combined, constitution, input.botThreadId);
  if (!attr.ok) return attr;
  const friction = checkFrictionDefault(combined, input.ownerMessage);
  if (!friction.ok) return friction;
  return checkRsiHardGuards(combined, "bot_ask", input.botThreadId, rsiStore, input.ownerMessage);
};

/** Checks a Bot's `send_to_user` message before delivering it to the owner. */
export const evaluateSendToUserPreAction = (input: {
  readonly message: string;
  readonly botThreadId?: ThreadId | undefined;
  readonly ownerMessage?: string | undefined;
  readonly observations?: ReadonlyArray<TurnObservation> | undefined;
  readonly enforceLiveStatusProvenance?: boolean | undefined;
  readonly constitution?: ConstitutionStore | undefined;
  readonly worldFacts?: WorldFactStore | undefined;
  readonly rsiStore?: RsiCompilerStore | undefined;
}): PreActionVerdict => {
  const constitution = input.constitution ?? activeConstitutionStore();
  const worldFacts = input.worldFacts ?? activeWorldFactStore();
  const rsiStore = input.rsiStore ?? activeRsiCompilerStore();

  const claimedKinds =
    input.enforceLiveStatusProvenance !== false && !LIVE_STATUS_QUALIFIER_RE.test(input.message)
      ? claimedLiveStatusKinds(input.message)
      : [];
  if (claimedKinds.length > 0) {
    const observations = input.observations ?? [];
    const claimedPrs = claimedPullRequestRefs(input.message);
    const latestByTool = new Map<string, TurnObservation>();
    for (const obs of observations) latestByTool.set(obs.toolName, obs);
    if (
      [...latestByTool.values()].some((obs) => {
        if (obs.pullRequests !== undefined) return STRUCTURED_TOOL_ERROR_RE.test(obs.summary);
        return observationContradictsLiveClaim(obs.summary);
      })
    ) {
      return {
        ok: false,
        code: "unverified_live_status",
        message:
          "Blocked: your live status claim contradicts the latest tool observation in this turn (0 running, local fallback, or non-zero failures). Report the observed state honestly.",
      };
    }
    for (const kind of claimedKinds) {
      if (
        kind === "ci" &&
        claimedPrs.length === 0 &&
        hasUnresolvedStructuredPrFailure(observations)
      ) {
        return {
          ok: false,
          code: "unverified_live_status",
          message:
            "Blocked: your live status claim contradicts an observed failing PR check in this turn. Report the observed state honestly.",
        };
      }
      if ((kind === "ci" || kind === "tests") && claimedPrs.length > 0) {
        const allPrsVerified = claimedPrs.every((prRef) => {
          let latestForPr: TurnObservation | undefined;
          for (let i = observations.length - 1; i >= 0; i -= 1) {
            const obs = observations[i];
            if (obs !== undefined && observationMatchesLiveDomain(obs, kind, [prRef])) {
              latestForPr = obs;
              break;
            }
          }
          return (
            latestForPr !== undefined && observationSupportsLiveClaim(latestForPr, kind, [prRef])
          );
        });
        if (!allPrsVerified) {
          return {
            ok: false,
            code: "unverified_live_status",
            message:
              "Blocked: live status claims ('all N boxes running', 'CI is green', 'deployed and live') require a fresh matching live check in this turn, or must be explicitly qualified as unverified/intended.",
          };
        }
        continue;
      }
      let latestForKind: TurnObservation | undefined;
      for (let i = observations.length - 1; i >= 0; i -= 1) {
        const obs = observations[i];
        if (obs !== undefined && observationMatchesLiveDomain(obs, kind, claimedPrs)) {
          latestForKind = obs;
          break;
        }
      }
      if (
        latestForKind === undefined ||
        !observationSupportsLiveClaim(latestForKind, kind, claimedPrs)
      ) {
        return {
          ok: false,
          code: "unverified_live_status",
          message:
            "Blocked: live status claims ('all N boxes running', 'CI is green', 'deployed and live') require a fresh matching live check in this turn, or must be explicitly qualified as unverified/intended.",
        };
      }
    }
  }

  const est = checkHumanTimeEstimate(input.message);
  if (!est.ok) return est;
  const ci = checkCiRunnerVisibility(input.message, worldFacts);
  if (!ci.ok) return ci;
  const attr = checkRuleAttribution(input.message, constitution, input.botThreadId);
  if (!attr.ok) return attr;
  const friction = checkFrictionDefault(input.message, input.ownerMessage);
  if (!friction.ok) return friction;
  return checkRsiHardGuards(
    input.message,
    "send_to_user",
    input.botThreadId,
    rsiStore,
    input.ownerMessage,
  );
};

/** Checks a Bot's outbound `t3_bot_message` for false attribution or prescriptive open handoffs. */
export const evaluateBotMessagePreAction = (input: {
  readonly message: string;
  readonly botThreadId?: ThreadId | undefined;
  readonly ownerMessage?: string | undefined;
  readonly constitution?: ConstitutionStore | undefined;
  readonly rsiStore?: RsiCompilerStore | undefined;
}): PreActionVerdict => {
  const constitution = input.constitution ?? activeConstitutionStore();
  const rsiStore = input.rsiStore ?? activeRsiCompilerStore();
  const attr = checkRuleAttribution(input.message, constitution, input.botThreadId);
  if (!attr.ok) return attr;
  const open = checkOpenDelegation(input.message, input.ownerMessage);
  if (!open.ok) return open;
  return checkRsiHardGuards(
    input.message,
    "bot_message",
    input.botThreadId,
    rsiStore,
    input.ownerMessage,
  );
};

const BARE_OWNER_ACK_RE =
  /^(?:yes|yeah|yep|yup|si|sí|ok|okay|sure|approved?|go\s+ahead|do\s+it|sounds?\s+good|lgtm|proceed|continue|thanks?|thank\s+you|dale|listo)[.!?\s]*$/iu;

const VERBATIM_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "have",
  "has",
  "had",
  "was",
  "were",
  "are",
  "not",
  "but",
  "you",
  "your",
  "can",
  "will",
  "should",
  "would",
  "could",
  "about",
  "what",
  "when",
  "where",
  "which",
  "how",
  "why",
  "all",
  "any",
  "some",
  "our",
  "their",
  "they",
  "them",
  "there",
  "here",
  "been",
  "being",
  "also",
  "just",
  "only",
  "more",
  "most",
  "very",
  "too",
  "now",
  "out",
  "off",
  "over",
  "under",
  "again",
  "still",
  "then",
  "than",
  "let",
  "lets",
  "make",
  "get",
  "got",
  "put",
  "set",
  "use",
  "using",
  "used",
  "new",
  "one",
  "two",
  "per",
  "via",
  "its",
  "him",
  "her",
  "his",
  "she",
  "bot",
  "bots",
  "thread",
  "message",
  "please",
  "need",
  "needs",
  "want",
  "wants",
  "ask",
  "asked",
  "tell",
  "told",
  "send",
  "sent",
  "forward",
  "hey",
  "hello",
  "check",
  "update",
  "status",
  "para",
  "con",
  "que",
  "del",
  "los",
  "las",
  "una",
  "uno",
  "por",
  "como",
  "sobre",
  "este",
  "esta",
  "eso",
  "esa",
]);

const VERBATIM_SPECIFIC_ID_RE =
  /(?:(?<![\p{L}\p{N}])#\d{2,}(?![\p{L}\p{N}])|\b[a-z]{2,8}-\d{2,}\b|https?:\/\/[^\s)>\]"'`]+|[\w.+-]+@[\w.-]+\.[a-z]{2,})/giu;

const ANAPHORIC_FORWARD_RE =
  /\b(?:this|that|it|same|above|attached|below|esto|eso|mismo|misma|adjunto)\b/iu;

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

const normalizeForVerbatimMatch = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .toLowerCase();

const stemVerbatimToken = (token: string): string => {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
};

const verbatimContentTokens = (text: string): Set<string> => {
  const normalized = normalizeForVerbatimMatch(text);
  const matches = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens = new Set<string>();
  for (const raw of matches) {
    const cjkRuns = raw.match(CJK_RUN_RE);
    if (cjkRuns !== null) {
      for (const run of cjkRuns) {
        const chars = Array.from(run);
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.add(`${chars[i]!}${chars[i + 1]!}`);
        }
      }
      continue;
    }
    if (raw.length < 3 || VERBATIM_STOPWORDS.has(raw)) continue;
    const stemmed = stemVerbatimToken(raw);
    if (stemmed.length < 3 || VERBATIM_STOPWORDS.has(stemmed)) continue;
    tokens.add(stemmed);
  }
  return tokens;
};

const extractCompleteIdentifiers = (normalizedText: string): Set<string> =>
  new Set(
    (normalizedText.match(VERBATIM_SPECIFIC_ID_RE) ?? []).map((id) =>
      id.replace(/[.,;:!?]+$/u, "").toLowerCase(),
    ),
  );

const escapeVerbatimRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const NEGATED_FORWARD_PREFIX_RE =
  /(?:^|[\s,;.!?])(?:don'?t|do\s+not|never|not|stop|avoid|no(?:\s+(?:le|la|les))?)\s+$/iu;

const ownerDirectsToTargetBot = (
  normalizedOwner: string,
  normalizedTarget: string,
): { readonly mentioned: boolean; readonly directed: boolean; readonly prohibited: boolean } => {
  const target = normalizedTarget.trim();
  if (target.length < 2) return { mentioned: false, directed: false, prohibited: false };
  const escaped = escapeVerbatimRegex(target).replace(/\s+/gu, "\\s+");
  const mentionRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u");
  if (!mentionRe.test(normalizedOwner)) {
    return { mentioned: false, directed: false, prohibited: false };
  }
  const prohibitedRe = new RegExp(
    `(?:^|[\\s,;.!?])(?:don'?t|do\\s+not|never|not|stop|avoid|no(?:\\s+(?:le|la|les))?)\\s+(?:ask|tell|send|forward|message|ping|share|pass|route|hand(?:\\s+off)?|mention|copy|include|quote|preguntale|dile|digas|manda(?:le)?|envia(?:le)?)\\b[^.!?\\n]{0,60}(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`,
    "iu",
  );
  if (prohibitedRe.test(normalizedOwner)) {
    return { mentioned: true, directed: false, prohibited: true };
  }
  const directedRe = new RegExp(
    `(?:^\\s*${escaped}\\s*[:,]|\\b(?:ask|tell|send|forward|message|ping|have|let|hand(?:\\s+off)?\\s+to|route\\s+to|pass(?:\\s+(?:this|that|it))?\\s+to|preguntale\\s+a|dile\\s+a|digas\\s+a|manda(?:le)?\\s+a|envia(?:le)?\\s+a)\\s+${escaped}(?![\\p{L}\\p{N}]))`,
    "gu",
  );
  let directed = false;
  let prohibited = false;
  for (const match of normalizedOwner.matchAll(directedRe)) {
    const before = normalizedOwner.slice(0, match.index ?? 0);
    if (NEGATED_FORWARD_PREFIX_RE.test(before)) {
      prohibited = true;
    } else {
      directed = true;
    }
  }
  return { mentioned: true, directed: directed && !prohibited, prohibited };
};

const botAttributesToOwner = (normalizedBot: string): boolean => {
  const ownerName = normalizeForVerbatimMatch(ownerWords().name.trim());
  const subject =
    ownerName === "" ? "the\\s+user" : `(?:${escapeVerbatimRegex(ownerName)}|the\\s+user)`;
  const attrRe = new RegExp(
    `(?:(?<![\\p{L}\\p{N}])${subject}(?:'s)?\\s+(?:asked|said|wants?|requested|sent|told|wrote|message|request|prompt|question)\\b|\\b(?:per|from|forwarding)\\s+${subject}(?:'s)?(?![\\p{L}\\p{N}]))`,
    "u",
  );
  return attrRe.test(normalizedBot);
};

/**
 * Decides whether a Bot-to-Bot handoff is about the owner's current message. Honors explicit
 * `includeOwnerMessage`; otherwise requires an explicit link plus topic alignment or anaphoric forward.
 */
export const shouldAttachOwnerVerbatimMessage = (input: {
  readonly botMessage: string;
  readonly ownerMessage: string | undefined;
  readonly targetBotName?: string | undefined;
  readonly includeOwnerMessage?: boolean | undefined;
}): boolean => {
  if (input.includeOwnerMessage === false) return false;
  if (input.ownerMessage === undefined) return false;
  const trimmedOwner = input.ownerMessage.trim();
  const trimmedBot = input.botMessage.trim();
  if (
    trimmedOwner === "" ||
    trimmedBot === "" ||
    trimmedOwner.length > MAX_VERBATIM_OWNER_QUOTE_CHARS ||
    holdsSecret(trimmedOwner)
  ) {
    return false;
  }
  if (input.includeOwnerMessage === true) return true;
  if (BARE_OWNER_ACK_RE.test(trimmedOwner)) return false;

  const normalizedOwner = normalizeForVerbatimMatch(trimmedOwner);
  const normalizedBot = normalizeForVerbatimMatch(trimmedBot);
  const targetDirection =
    input.targetBotName === undefined
      ? { mentioned: false, directed: false, prohibited: false }
      : ownerDirectsToTargetBot(normalizedOwner, normalizeForVerbatimMatch(input.targetBotName));
  if (targetDirection.prohibited) return false;

  const ownerIds = extractCompleteIdentifiers(normalizedOwner);
  if (ownerIds.size > 0) {
    const botIds = extractCompleteIdentifiers(normalizedBot);
    for (const id of ownerIds) {
      if (botIds.has(id)) return true;
    }
  }

  const ownerTokens = verbatimContentTokens(trimmedOwner);
  const botTokens = verbatimContentTokens(trimmedBot);
  const targetTokens =
    input.targetBotName === undefined
      ? new Set<string>()
      : verbatimContentTokens(normalizeForVerbatimMatch(input.targetBotName));
  let shared = 0;
  for (const token of ownerTokens) {
    if (targetTokens.has(token)) continue;
    if (botTokens.has(token)) shared += 1;
  }

  if (botAttributesToOwner(normalizedBot) && shared >= 1) {
    return true;
  }

  if (targetDirection.directed) {
    if (shared >= 1) return true;
    const nonTargetOwnerCount = [...ownerTokens].filter((token) => !targetTokens.has(token)).length;
    if (nonTargetOwnerCount <= 3 && ANAPHORIC_FORWARD_RE.test(normalizedOwner)) {
      return true;
    }
  }

  return false;
};

/** Prepends the owner's verbatim prompt on Bot-to-Bot forwards when clean and not already quoted. */
export const attachOwnerVerbatimMessage = (
  botMessage: string,
  ownerMessage: string | undefined,
): string => {
  if (ownerMessage === undefined) return botMessage;
  const trimmed = ownerMessage.trim();
  if (trimmed === "" || trimmed.length > MAX_VERBATIM_OWNER_QUOTE_CHARS || holdsSecret(trimmed)) {
    return botMessage;
  }
  const normalizedOwner = trimmed.replace(/\s+/gu, " ");
  if (botMessage.includes(trimmed) || botMessage.replace(/\s+/gu, " ").includes(normalizedOwner)) {
    return botMessage;
  }
  // standingGuard recognizes these wrappers by the same owner name (ownerVerbatimPatterns).
  const label = `${ownerWords().possessive} verbatim message`;
  return trimmed.includes("\n")
    ? `[${label}:]\n${trimmed}\n[/${label}]\n\n${botMessage}`
    : `[${label}: "${trimmed}"]\n\n${botMessage}`;
};

const readAttestedOwnerMessageText = Effect.fn("NukoPreAction.readAttestedOwnerMessageText")(
  function* (botThreadId: ThreadId) {
    const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
    if (Option.isNone(threadsOpt)) return undefined;
    const callerRun = yield* nukoCallerRunFor(threadsOpt.value, botThreadId);
    if (callerRun === null) return undefined;
    const ownerMsg = yield* nukoBotTurnOwnerMessage(
      threadsOpt.value,
      botThreadId,
      callerRun.id,
      callerRun.enteredAt,
    );
    return ownerMsg?.text;
  },
  Effect.catchCause(() => Effect.undefined),
);

const preActionFailure = (verdict: Extract<PreActionVerdict, { readonly ok: false }>) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `[Nuko pre-action check: ${verdict.code}] ${verdict.message}`,
  });

export const nukoGuardThreadLaunch = Effect.fn("NukoPreAction.guardThreadLaunch")(
  function* (input: {
    readonly brief: string;
    readonly title?: string | undefined;
    readonly callerIsBot: boolean;
    readonly botThreadId?: ThreadId | undefined;
    readonly targetEnvironmentLabel?: string | undefined;
    readonly requestedProviderInstanceId?: string | undefined;
    readonly requestedModel?: string | undefined;
    readonly requestedDriverKind?: string | undefined;
  }) {
    if (!input.callerIsBot) return;
    if (
      input.brief.trim() === "" &&
      (input.title === undefined || input.title.trim() === "") &&
      input.requestedProviderInstanceId === undefined &&
      input.requestedModel === undefined
    ) {
      return;
    }
    let targetEnvironmentLabel = input.targetEnvironmentLabel;
    if (targetEnvironmentLabel === undefined) {
      const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
      if (Option.isSome(envOpt)) {
        targetEnvironmentLabel = yield* envOpt.value.getDescriptor.pipe(
          Effect.map((descriptor) => descriptor.label),
          Effect.orElseSucceed(() => undefined),
        );
      }
    }
    const ownerMessage =
      input.botThreadId === undefined
        ? undefined
        : yield* readAttestedOwnerMessageText(input.botThreadId);
    const verdict = evaluateThreadLaunchPreAction({
      brief: input.brief,
      title: input.title,
      botThreadId: input.botThreadId,
      targetEnvironmentLabel,
      ownerMessage,
      requestedProviderInstanceId: input.requestedProviderInstanceId,
      requestedModel: input.requestedModel,
      requestedDriverKind: input.requestedDriverKind,
    });
    if (!verdict.ok) return yield* preActionFailure(verdict);
  },
);

export const nukoGuardBotAsk = Effect.fn("NukoPreAction.guardBotAsk")(function* (input: {
  readonly botThreadId: ThreadId;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }>;
}) {
  const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const callerRun = Option.isSome(threadsOpt)
    ? yield* nukoCallerRunFor(threadsOpt.value, input.botThreadId).pipe(
        Effect.orElseSucceed(() => null),
      )
    : null;
  const ownerMessage = yield* readAttestedOwnerMessageText(input.botThreadId);
  const activeDerived =
    callerRun === null
      ? undefined
      : yield* nukoDeriveBotTurnTaskGrant(input.botThreadId, { callerRun });
  const observations =
    callerRun === null ? [] : getTurnObservations(input.botThreadId, callerRun.id);
  const verdict = evaluateBotAskPreAction({
    question: input.question,
    options: input.options,
    botThreadId: input.botThreadId,
    ownerMessage,
    taskGrantWithheld: activeDerived?.grant.mergeWithheld === true,
    observations,
  });
  if (!verdict.ok) return yield* preActionFailure(verdict);
});

export const nukoGuardBotSendToUserMessage = Effect.fn("NukoPreAction.guardBotSendToUserMessage")(
  function* (message: string) {
    const scopeOpt = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scopeOpt) || scopeOpt.value.thread?.bot !== true) return;
    const botThreadId = scopeOpt.value.thread.threadId;
    const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
    const activeRunId = Option.isSome(threadsOpt)
      ? yield* threadsOpt.value.getThreadShell(botThreadId).pipe(
          Effect.map((shell) => shell?.activeRunId ?? null),
          Effect.orElseSucceed(() => null),
        )
      : null;
    const ownerMessage = yield* readAttestedOwnerMessageText(botThreadId);
    const observations = activeRunId === null ? [] : getTurnObservations(botThreadId, activeRunId);
    const verdict = evaluateSendToUserPreAction({
      message,
      botThreadId,
      ownerMessage,
      observations,
      enforceLiveStatusProvenance: activeRunId !== null,
    });
    if (!verdict.ok) return yield* preActionFailure(verdict);
  },
);

export const nukoPrepareBotMessage = Effect.fn("NukoPreAction.prepareBotMessage")(function* (
  message: string,
  options?: {
    readonly targetBotName?: string | undefined;
    readonly includeOwnerMessage?: boolean | undefined;
  },
) {
  const scopeOpt = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(scopeOpt) || scopeOpt.value.thread?.bot !== true) return message;
  const botThreadId = scopeOpt.value.thread.threadId;
  const ownerMessage = yield* readAttestedOwnerMessageText(botThreadId);
  const verdict = evaluateBotMessagePreAction({ message, botThreadId, ownerMessage });
  if (!verdict.ok) return yield* preActionFailure(verdict);
  if (
    !shouldAttachOwnerVerbatimMessage({
      botMessage: message,
      ownerMessage,
      targetBotName: options?.targetBotName,
      includeOwnerMessage: options?.includeOwnerMessage,
    })
  ) {
    return message;
  }
  return attachOwnerVerbatimMessage(message, ownerMessage);
});

/**
 * Deterministic Contextual Integrity (CI) pre-action guard for outbound messages/comments:
 * blocks drafts that disclose `restricted` or `private_owner` memories to external/public channels.
 */
export function evaluateOutboundContextualIntegrityPreAction(input: {
  readonly draftText: string;
  readonly memories: ReadonlyArray<{
    readonly text: string;
    readonly scope?: MemoryScope | undefined;
  }>;
  readonly target: ContextualIntegrityTarget;
}): PreActionVerdict {
  const result = checkOutboundContextualIntegrity(input);
  if (result.allowed) return { ok: true };
  const first = result.violations[0]!;
  return {
    ok: false,
    code: "contextual_integrity_leak",
    message: `Blocked outbound message: ${first.reason} (matched: ${first.matchedTerms.slice(0, 4).join(", ")}). Remove private/restricted details or obtain explicit owner disclosure authorization.`,
  };
}
