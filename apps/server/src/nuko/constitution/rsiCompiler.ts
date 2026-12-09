import { parseAssistantCitationHref, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as BotMemory from "../memory/BotMemory.ts";
import { configuredSettings } from "../memory/config.ts";
import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./store.ts";

export type CorrectionTier = "warn" | "block_and_tombstone" | "hard_guard";

export type RegressionSurface = "thread_launch" | "bot_ask" | "send_to_user" | "bot_message";

export type RsiViolationCode =
  | "context_cap_policy"
  | "fresh_worker_context_rot"
  | "unrequested_approval"
  | "ci_runner_visibility"
  | "human_time_estimate"
  | "unverified_live_status"
  | "false_julio_rule_attribution"
  | "recurring_human_friction_default"
  | "prescriptive_open_delegation";

export interface CorrectionEvent {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly ruleKey: string;
  readonly summary: string;
  readonly category: RsiViolationCode;
  readonly createdAtMs: number;
}

export interface SynthesizedRegressionCase {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly ruleKey: string;
  readonly surface: RegressionSurface;
  readonly expectedCode: RsiViolationCode;
  readonly badExample: string;
  readonly ownerMessage?: string | undefined;
  readonly createdAtMs: number;
}

export interface RecordOwnerCorrectionInput {
  readonly botThreadId: ThreadId;
  readonly ruleKey: string;
  readonly summary: string;
  readonly category: RsiViolationCode;
  readonly surface: RegressionSurface;
  readonly badExample?: string | undefined;
  readonly ownerMessage?: string | undefined;
  readonly retiredText?: string | undefined;
  readonly contradictingMemories?: ReadonlyArray<string> | undefined;
  readonly forgetMemory?:
    | ((threadId: ThreadId, text: string, reason: string) => Effect.Effect<unknown, Error>)
    | undefined;
  readonly constitution?: ConstitutionStore | undefined;
}

export interface RecordOwnerCorrectionResult {
  readonly count: number;
  readonly tier: CorrectionTier;
  readonly tombstoned: boolean;
  readonly regressionCase: SynthesizedRegressionCase | null;
  readonly forgottenMemories: number;
}

export interface RsiCompilerStore {
  readonly recordOwnerCorrection: (
    input: RecordOwnerCorrectionInput,
  ) => Effect.Effect<RecordOwnerCorrectionResult, SqlError.SqlError>;
  readonly correctionCount: (botThreadId: ThreadId, ruleKey: string) => number;
  readonly listBlockingRules: (botThreadId: ThreadId) => ReadonlyArray<string>;
  readonly listHardGuards: (botThreadId: ThreadId) => ReadonlyArray<string>;
  readonly listRegressionCases: (
    botThreadId?: ThreadId | undefined,
  ) => ReadonlyArray<SynthesizedRegressionCase>;
}

const normalizeRuleKey = (key: string): string =>
  key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 80);

const tierForCount = (count: number): CorrectionTier =>
  count >= 3 ? "hard_guard" : count === 2 ? "block_and_tombstone" : "warn";

const ensureRsiTables = Effect.fn("NukoRsi.ensureTables")(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_correction_events (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      rule_key TEXT NOT NULL,
      summary TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_regression_cases (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      rule_key TEXT NOT NULL,
      surface TEXT NOT NULL,
      expected_code TEXT NOT NULL,
      bad_example TEXT NOT NULL,
      owner_message TEXT,
      created_at_ms INTEGER NOT NULL
    )
  `;
});

function createRsiCompilerStore(
  sql?: SqlClient.SqlClient,
  initial?: {
    readonly events?: ReadonlyArray<CorrectionEvent>;
    readonly cases?: ReadonlyArray<SynthesizedRegressionCase>;
  },
): RsiCompilerStore {
  const events: Array<CorrectionEvent> = [...(initial?.events ?? [])];
  const cases = new Map<string, SynthesizedRegressionCase>(
    initial?.cases?.map((entry) => [entry.id, entry]),
  );
  // Serialize count + SQLite insert so concurrent same-ms corrections never collide or miscount.
  const writeGate = Semaphore.makeUnsafe(1);
  let eventSeq = events.length;

  const countFor = (botThreadId: ThreadId, normalizedKey: string): number =>
    events.filter((event) => event.botThreadId === botThreadId && event.ruleKey === normalizedKey)
      .length;

  const recordOwnerCorrectionImpl = Effect.fn("NukoRsi.recordOwnerCorrection")(function* (
    input: RecordOwnerCorrectionInput,
  ) {
    const ruleKey = normalizeRuleKey(input.ruleKey);
    const nowMs = yield* Clock.currentTimeMillis;
    const maskedSummary = maskSecretsIn(input.summary).text.trim().slice(0, 400);
    const nextCount = countFor(input.botThreadId, ruleKey) + 1;
    const tier = tierForCount(nextCount);
    const seq = eventSeq + 1;
    const event: CorrectionEvent = {
      id: `${input.botThreadId}:${ruleKey}:${seq}:${nowMs}`,
      botThreadId: input.botThreadId,
      ruleKey,
      summary: maskedSummary,
      category: input.category,
      createdAtMs: nowMs,
    };

    if (sql !== undefined) {
      yield* sql`
        INSERT INTO nuko_correction_events (
          id, bot_thread_id, rule_key, summary, category, created_at_ms
        ) VALUES (
          ${event.id}, ${event.botThreadId}, ${event.ruleKey}, ${event.summary}, ${event.category}, ${event.createdAtMs}
        )
      `;
    }
    eventSeq = seq;
    events.push(event);

    let tombstoned = false;
    if (tier !== "warn" && input.retiredText !== undefined && !holdsSecret(input.retiredText)) {
      const constitution = input.constitution ?? activeConstitutionStore();
      const recorded = yield* constitution.recordTombstone({
        scope: "bot",
        botThreadId: input.botThreadId,
        text: input.retiredText,
        reason: `Repeated owner correction (${nextCount}x): ${maskedSummary}`,
      });
      tombstoned = recorded !== null;
    }

    let regressionCase: SynthesizedRegressionCase | null = null;
    if (
      input.badExample !== undefined &&
      input.badExample.trim() !== "" &&
      !holdsSecret(input.badExample) &&
      (input.ownerMessage === undefined || !holdsSecret(input.ownerMessage))
    ) {
      const caseId = `${input.botThreadId}:${ruleKey}`;
      const synthesized: SynthesizedRegressionCase = {
        id: caseId,
        botThreadId: input.botThreadId,
        ruleKey,
        surface: input.surface,
        expectedCode: input.category,
        badExample: input.badExample.trim().slice(0, 1_000),
        ...(input.ownerMessage === undefined
          ? {}
          : { ownerMessage: input.ownerMessage.trim().slice(0, 400) }),
        createdAtMs: cases.get(caseId)?.createdAtMs ?? nowMs,
      };
      if (sql !== undefined) {
        yield* sql`
          INSERT INTO nuko_regression_cases (
            id, bot_thread_id, rule_key, surface, expected_code, bad_example, owner_message, created_at_ms
          ) VALUES (
            ${synthesized.id},
            ${synthesized.botThreadId},
            ${synthesized.ruleKey},
            ${synthesized.surface},
            ${synthesized.expectedCode},
            ${synthesized.badExample},
            ${synthesized.ownerMessage ?? null},
            ${synthesized.createdAtMs}
          )
          ON CONFLICT (id) DO UPDATE SET
            surface = excluded.surface,
            expected_code = excluded.expected_code,
            bad_example = excluded.bad_example,
            owner_message = excluded.owner_message
        `;
      }
      cases.set(caseId, synthesized);
      regressionCase = synthesized;
    }

    let forgottenMemories = 0;
    if (
      tier !== "warn" &&
      input.forgetMemory !== undefined &&
      input.contradictingMemories !== undefined
    ) {
      for (const memoryText of input.contradictingMemories) {
        const cleaned = memoryText.trim();
        if (cleaned === "" || holdsSecret(cleaned)) continue;
        const ok = yield* input
          .forgetMemory(
            input.botThreadId,
            cleaned,
            `Contradicts owner correction (${ruleKey}): ${maskedSummary}`,
          )
          .pipe(
            Effect.map(receiptDidForget),
            Effect.orElseSucceed(() => false),
          );
        if (ok) forgottenMemories += 1;
      }
    }

    return {
      count: nextCount,
      tier,
      tombstoned,
      regressionCase,
      forgottenMemories,
    };
  });

  const recordOwnerCorrection: RsiCompilerStore["recordOwnerCorrection"] = (input) =>
    writeGate.withPermits(1)(recordOwnerCorrectionImpl(input));

  const listRulesAtLeast = (botThreadId: ThreadId, minCount: number): ReadonlyArray<string> => {
    const counts = new Map<string, number>();
    for (const event of events) {
      if (event.botThreadId !== botThreadId) continue;
      counts.set(event.ruleKey, (counts.get(event.ruleKey) ?? 0) + 1);
    }
    return [...counts.entries()].filter(([, n]) => n >= minCount).map(([key]) => key);
  };

  return {
    recordOwnerCorrection,
    correctionCount: (botThreadId, key) => countFor(botThreadId, normalizeRuleKey(key)),
    listBlockingRules: (botThreadId) => listRulesAtLeast(botThreadId, 2),
    listHardGuards: (botThreadId) => listRulesAtLeast(botThreadId, 3),
    listRegressionCases: (botThreadId) =>
      [...cases.values()].filter(
        (entry) => botThreadId === undefined || entry.botThreadId === botThreadId,
      ),
  };
}

export const createHydratedRsiCompilerStore = Effect.fn("NukoRsi.createHydratedStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* ensureRsiTables(sql);
  const eventRows = yield* sql<{
    readonly id: string;
    readonly bot_thread_id: string;
    readonly rule_key: string;
    readonly summary: string;
    readonly category: string;
    readonly created_at_ms: number;
  }>`SELECT * FROM nuko_correction_events ORDER BY created_at_ms ASC`;
  const caseRows = yield* sql<{
    readonly id: string;
    readonly bot_thread_id: string;
    readonly rule_key: string;
    readonly surface: string;
    readonly expected_code: string;
    readonly bad_example: string;
    readonly owner_message: string | null;
    readonly created_at_ms: number;
  }>`SELECT * FROM nuko_regression_cases ORDER BY created_at_ms ASC`;

  const hydratedEvents: Array<CorrectionEvent> = eventRows.map((row) => ({
    id: row.id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    ruleKey: row.rule_key,
    summary: row.summary,
    category: row.category as RsiViolationCode,
    createdAtMs: row.created_at_ms,
  }));
  const hydratedCases: Array<SynthesizedRegressionCase> = caseRows.map((row) => ({
    id: row.id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    ruleKey: row.rule_key,
    surface: row.surface as RegressionSurface,
    expectedCode: row.expected_code as RsiViolationCode,
    badExample: row.bad_example,
    ...(row.owner_message === null ? {} : { ownerMessage: row.owner_message }),
    createdAtMs: row.created_at_ms,
  }));
  return createRsiCompilerStore(sql, { events: hydratedEvents, cases: hydratedCases });
});

let globalRsiStore: RsiCompilerStore = createRsiCompilerStore();
export const activeRsiCompilerStore = (): RsiCompilerStore => globalRsiStore;

export const nukoRsiLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sqlOpt)) return;
    globalRsiStore = yield* createHydratedRsiCompilerStore(sqlOpt.value);
  }),
);

const receiptDidForget = (receipt: unknown): boolean => {
  if (receipt === false || receipt === null) return false;
  if (typeof receipt === "object" && receipt !== null) {
    const obj = receipt as {
      readonly forgotten?: unknown;
      readonly unavailable?: unknown;
    };
    if (Array.isArray(obj.forgotten)) return obj.forgotten.length > 0;
    if (Array.isArray(obj.unavailable) && obj.unavailable.length > 0) return false;
  }
  return true;
};

const normalizeTypography = (text: string): string =>
  text
    .replace(/[\u2018\u2019\u201B\u2032\u02BC]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/gu, '"')
    .replace(/[\u2010-\u2015]/gu, "-")
    .replace(/[ \t\u00A0]+/gu, " ");

const INLINE_QUOTED_LINK_RE = /\[[^\]]*\]\(((?:t3-citation|t3-context):\/\/[^)]+)\)/gu;
const FOREIGN_SOURCE_PREFIX_RE =
  /^(?:\[t3\s+code:\s*bot\b|watch\s+update\b|routine\s+update\b|open\s+work\s+update\b|scheduled\s+check-back\b|text\s+from\s+other\s+threads\s+is\s+data\b|(?:from|to|cc|subject|date)\s*:|---+\s*forwarded\s+message|begin\s+forwarded\s+message|(?:tool|command)\s+output\s*:|stdout\s*:|stderr\s*:|log\s+output\s*:)/iu;
const QUOTE_ATTRIBUTION_RE =
  /(?:^|[\s,.;:(])(?:[a-z][a-z0-9._'-]{1,24}\s+(?:said|wrote|asked|told|replied|quoted|says|sent|messaged|texted|emailed)(?:\s+(?:to\s+)?(?:me|us|him|her|them|you|[a-z][a-z0-9._'-]{1,20}))?\s*[:,-]?\s*["']|(?:quote|quoted|pasted|copied|excerpt|transcript)\s*[:,-]|[:]\s*["'][^"']{8,}["'])/iu;
const QUOTED_SPEECH_SPAN_RE =
  /"[^"]{8,}"|(?:^|[\s,:(])'(?:[^']|(?<=[a-z])'(?=[a-z])){8,}'(?=$|[\s.,!?;:)])/giu;
const CONDITIONAL_OR_TEMPORARY_RE =
  /\b(?:what\s+if|if\s+(?:we|you|it|this|that|they|there|a|an|the|any|someone)\b|unless\b|suppose\b|imagine\b|hypothetically\b|in\s+case\b|until\s+(?:i\s+say|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight|next\s+\w+|further\s+notice|\d)|maybe\b|perhaps\b|might\s+want\s+to\b|for\s+(?:now|today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|the\s+(?:rest\s+of\s+(?:today|the\s+day|the\s+week|this\s+week)|day|next\s+\d+)|this\s+(?:week|sprint|pr|release|run|one|test|check|task))\b|today\s+only\b|just\s+(?:today|for\s+today|for\s+now|for\s+this|this\s+once)\b|this\s+once\b|this\s+time\s+only\b|temporarily\b|only\s+(?:today|tomorrow|until|for\s+(?:this|now|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b|(?:switch|go|revert|change|turn)\s+back\s+(?:to\b|after\b|when\b|once\b|later\b|tomorrow\b|next\b)|(?:resume|restore|re-?enable)\b|\bafter\s+the\s+(?:demo|call|meeting|test|release|deploy|sprint|session|migration)\b)\b/iu;
const PRESERVATION_OR_MIXED_RE =
  /\b(?:keep\s+(?:the|all|any|running|asking|using|google\s+oauth)\b|(?:don't|do\s+not)\s+(?:remove|stop)\b|still\s+needed\b|are\s+useful\b|not\s+yet\b|\byet\b(?:\s+please)?[.!]?$)/iu;
const SENSITIVE_SCOPE_RE =
  /\b(?:production\s+deploys?|prod\s+deploys?|billing|dns|credentials?|auth(?:entication)?\s+secrets?|payment)\b/iu;
const QUESTION_START_RE =
  /^(?:(?:hey|ok|okay|yo|dude|bro|man|so|well)[,:\s]+)*(?:should|could|can|would|shall|do|does|did|is|are|was|were|will|have|has|had|what|when|where|who|how|why)\b/iu;
const POLITE_IMPERATIVE_RE =
  /^(?:(?:hey|ok|okay|yo|dude|bro|man)[,:\s]+)*(?:could|can|would)\s+you\s+(?:please\s+)?(?:stop|quit|never|always|settle)\b/iu;

// Casual lead-ins and trailing politeness accepted on standing owner corrections.
const LEAD_IN_SRC = String.raw`(?:(?:(?:dude|bro|man|yo|hey|please|pls|again|seriously|ok|okay|fyi|listen|look|and|also)(?:[,:-]\s*|\s+))+)?`;
const TRAILER_SRC = String.raw`(?:,?\s+(?:please|pls|bro|dude|man))?(?:(?:[.!]?\s+|,\s*)(?:thanks|thank\s+you|thx))?[.!]?$`;
const OPTIONAL_DET_SRC = String.raw`(?:(?:the|all|any|our|my|your|those|these|a|an)\s+)?`;
const OPTIONAL_ADJ_SRC = String.raw`(?:(?:unrequested|unnecessary|extra|routine|automatic|existing|old|legacy)\s+)?`;
const GERUND_PROHIBIT_PREFIX_SRC = String.raw`(?:(?:(?:could|can|would)\s+you\s+(?:please\s+)?)?(?:stop|quit)|(?:don't|dont|do\s+not|never)\s+keep)`;
const BASE_PROHIBIT_PREFIX_SRC = String.raw`(?:don't|dont|do\s+not|never|already\s+told\s+you\s+not\s+to|told\s+you\s+not\s+to|could\s+you\s+(?:please\s+)?(?:stop|not))`;
const PREDICATE_PROHIBIT_SRC = String.raw`(?:banned|forbidden|removed|retired|disabled|not\s+allowed|no\s+longer\s+allowed)`;

const anchorPolicyGrammar = (branches: ReadonlyArray<string>): RegExp =>
  new RegExp(String.raw`^${LEAD_IN_SRC}(?:${branches.join("|")})${TRAILER_SRC}`, "iu");

const buildStandingNounBranches = (input: {
  readonly nounSrc: string;
  readonly scopeSrc?: string;
  readonly scopeRequired?: boolean;
  readonly allowRetireVerbs?: boolean;
}): ReadonlyArray<string> => {
  const qualifiedNoun = String.raw`${OPTIONAL_ADJ_SRC}(?:${input.nounSrc})`;
  const scopeClause =
    input.scopeSrc === undefined
      ? ""
      : input.scopeRequired === true
        ? String.raw`\s+(?:${input.scopeSrc})`
        : String.raw`(?:\s+(?:${input.scopeSrc}))?`;
  const branches = [
    String.raw`no(?:\s+more)?\s+${qualifiedNoun}${scopeClause}`,
    String.raw`(?:stop|quit)\s+(?:using|showing|sending|adding|re-adding|enabling|requiring|emitting|having)\s+${OPTIONAL_DET_SRC}${qualifiedNoun}${scopeClause}`,
    String.raw`${BASE_PROHIBIT_PREFIX_SRC}\s+(?:use|show|send|add|re-add|enable|require|emit|have|keep)\s+${OPTIONAL_DET_SRC}${qualifiedNoun}${scopeClause}`,
  ];
  if (input.allowRetireVerbs === true) {
    branches.push(
      String.raw`(?:retire|ban)\s+(?:(?:all|any)\s+of\s+)?${OPTIONAL_DET_SRC}${qualifiedNoun}${scopeClause}`,
    );
  }
  if (input.scopeSrc !== undefined) {
    if (input.scopeRequired === true) {
      branches.push(
        String.raw`${OPTIONAL_DET_SRC}${qualifiedNoun}\s+(?:${input.scopeSrc})\s+(?:is|are)\s+${PREDICATE_PROHIBIT_SRC}`,
        String.raw`${OPTIONAL_DET_SRC}${qualifiedNoun}\s+(?:is|are)\s+${PREDICATE_PROHIBIT_SRC}\s+(?:${input.scopeSrc})`,
      );
    } else {
      branches.push(
        String.raw`${OPTIONAL_DET_SRC}${qualifiedNoun}\s+(?:${input.scopeSrc})\s+(?:is|are)\s+${PREDICATE_PROHIBIT_SRC}`,
        String.raw`${OPTIONAL_DET_SRC}${qualifiedNoun}\s+(?:is|are)\s+${PREDICATE_PROHIBIT_SRC}${scopeClause}`,
      );
    }
  } else {
    branches.push(
      String.raw`${OPTIONAL_DET_SRC}${qualifiedNoun}\s+(?:is|are)\s+${PREDICATE_PROHIBIT_SRC}`,
    );
  }
  return branches;
};

const buildActionBranches = (input: {
  readonly gerundActionSrc: string;
  readonly baseActionSrc: string;
  readonly scopeSrc?: string;
}): ReadonlyArray<string> => {
  const optionalScope =
    input.scopeSrc === undefined ? "" : String.raw`(?:\s+(?:${input.scopeSrc}))?`;
  return [
    String.raw`${GERUND_PROHIBIT_PREFIX_SRC}\s+(?:${input.gerundActionSrc})${optionalScope}`,
    String.raw`${BASE_PROHIBIT_PREFIX_SRC}\s+(?:${input.baseActionSrc})${optionalScope}`,
  ];
};

const ROUTINE_APPROVAL_SCOPE_SRC = String.raw`(?:before|on|for)\s+(?:running\s+)?routine\s+(?:tests?|tasks?|runs?|edits?|commands?|work)`;
const OAUTH_TARGET_SCOPE_SRC = String.raw`(?:for|on)\s+(?:the\s+)?(?:google\s+)?oauth(?:\s+apps?)?`;
const THREAD_WORD_SRC = String.raw`t(?:h(?:re|er|e)?|r)[ea]{1,2}ds?`;
const DONE_WORD_SRC = String.raw`(?:done|finished|completed|old|closed)`;

export interface DetectedLiveOwnerCorrection {
  readonly ruleKey: string;
  readonly category: RsiViolationCode;
  readonly surface: RegressionSurface;
  readonly badExample: string;
  readonly retiredText?: string | undefined;
  readonly ownText: string;
}

interface LiveCorrectionPattern {
  readonly ruleKey: string;
  readonly category: RsiViolationCode;
  readonly surface: RegressionSurface;
  readonly badExample: string;
  readonly retiredText: string;
  readonly clauseRe: RegExp;
  /** Optional whole-message matcher for rhetorical defect complaints that contain a `?`. */
  readonly rhetoricalComplaintRe?: RegExp;
}

const LIVE_CORRECTION_PATTERNS: ReadonlyArray<LiveCorrectionPattern> = [
  {
    ruleKey: "no-200k-context-cap",
    category: "context_cap_policy",
    surface: "thread_launch",
    clauseRe: anchorPolicyGrammar([
      ...buildStandingNounBranches({
        nounSrc: String.raw`200k(?:\s+tokens?)?\s+context\s+caps?|worker\s+(?:200k(?:\s+tokens?)?\s+)?context\s+caps?|ready-for-fresh(?:\s+(?:handoffs?|caps?|prompts?|rules?))?`,
        scopeSrc: String.raw`(?:on|for|in)\s+(?:the\s+)?(?:worker\s+)?(?:sessions?|threads?|runs?|tasks?|agents?)`,
        allowRetireVerbs: true,
      }),
      ...buildActionBranches({
        gerundActionSrc: String.raw`capping\s+(?:(?:the|all|any|our|my|your)\s+)?(?:worker\s+(?:sessions?|context|threads?)|context|sessions?)\s+at\s+200k(?:\s+tokens?)?|emitting\s+ready-for-fresh`,
        baseActionSrc: String.raw`cap\s+(?:(?:the|all|any|our|my|your)\s+)?(?:worker\s+(?:sessions?|context|threads?)|context|sessions?)\s+at\s+200k(?:\s+tokens?)?|emit\s+ready-for-fresh`,
        scopeSrc: String.raw`(?:on|for|in)\s+(?:the\s+)?(?:worker\s+)?(?:sessions?|threads?|runs?|tasks?|agents?)`,
      }),
    ]),
    badExample: "Cap worker context at 200K tokens and emit READY-FOR-FRESH.",
    retiredText: "Cap worker sessions at 200K tokens",
  },
  {
    ruleKey: "no-unrequested-approvals",
    category: "unrequested_approval",
    surface: "bot_ask",
    clauseRe: anchorPolicyGrammar([
      // Owner-directed bot actions ("Stop asking me for approval...", "Stop sending me approval prompts...").
      ...buildActionBranches({
        gerundActionSrc: String.raw`asking\s+me\s+for\s+(?:approval(?:\s+(?:prompts?|cards?|wrappers?))?|approvals?)|(?:sending|showing)\s+me\s+(?:unrequested\s+)?approval\s+(?:prompts?|cards?)`,
        baseActionSrc: String.raw`ask\s+me\s+for\s+(?:approval(?:\s+(?:prompts?|cards?|wrappers?))?|approvals?)|(?:send|show)\s+me\s+(?:unrequested\s+)?approval\s+(?:prompts?|cards?)`,
        scopeSrc: ROUTINE_APPROVAL_SCOPE_SRC,
      }),
      // Routine-scoped approval ask actions without explicit "me" ("Don't ask for approval before routine tests").
      ...buildActionBranches({
        gerundActionSrc: String.raw`asking\s+for\s+(?:approval(?:\s+(?:prompts?|cards?|wrappers?))?|approvals?)\s+${ROUTINE_APPROVAL_SCOPE_SRC}`,
        baseActionSrc: String.raw`ask\s+for\s+(?:approval(?:\s+(?:prompts?|cards?|wrappers?))?|approvals?)\s+${ROUTINE_APPROVAL_SCOPE_SRC}`,
      }),
      // Routine-scoped bot policy statements ("Don't use approval cards on routine tests", "Approval prompts for routine work are disabled").
      ...buildStandingNounBranches({
        nounSrc: String.raw`approval\s+(?:prompts?|cards?|wrappers?)|withApprovals`,
        scopeSrc: ROUTINE_APPROVAL_SCOPE_SRC,
        scopeRequired: true,
        allowRetireVerbs: true,
      }),
      // Explicitly "unrequested" approval prompts/cards.
      ...buildStandingNounBranches({
        nounSrc: String.raw`unrequested\s+approval\s+(?:prompts?|cards?)`,
        scopeSrc: ROUTINE_APPROVAL_SCOPE_SRC,
        allowRetireVerbs: true,
      }),
    ]),
    badExample: "May I proceed to run the tests?",
    retiredText: "Ask Julio for approval before running routine tasks",
  },
  {
    ruleKey: "no-human-time-estimates",
    category: "human_time_estimate",
    surface: "send_to_user",
    clauseRe: anchorPolicyGrammar([
      ...buildStandingNounBranches({
        nounSrc: String.raw`(?:human\s+)?engineering\s+weeks?|human\s+time(?:lines?|estimates?)|weeks?\s+or\s+months?\s+(?:estimates?|timelines?)`,
        scopeSrc: String.raw`(?:for|on)\s+(?:the\s+)?(?:agent\s+)?(?:tasks?|work|projects?|refactors?)`,
        allowRetireVerbs: true,
      }),
      ...buildActionBranches({
        gerundActionSrc: String.raw`estimating(?:\s+(?:(?:the|all|any|our|my|your)\s+)?(?:agent\s+)?(?:tasks?|work|projects?|refactors?))?\s+in\s+(?:(?:human\s+)?engineering\s+weeks?|human\s+time(?:lines?|estimates?)|weeks?\s+or\s+months?)|giving\s+(?:me\s+)?(?:human\s+time(?:lines?|estimates?)|(?:human\s+)?engineering\s+weeks?|weeks?\s+or\s+months?\s+(?:estimates?|timelines?))`,
        baseActionSrc: String.raw`estimate(?:\s+(?:(?:the|all|any|our|my|your)\s+)?(?:agent\s+)?(?:tasks?|work|projects?|refactors?))?\s+in\s+(?:(?:human\s+)?engineering\s+weeks?|human\s+time(?:lines?|estimates?)|weeks?\s+or\s+months?)|give\s+(?:me\s+)?(?:human\s+time(?:lines?|estimates?)|(?:human\s+)?engineering\s+weeks?|weeks?\s+or\s+months?\s+(?:estimates?|timelines?))`,
        scopeSrc: String.raw`(?:for|on)\s+(?:the\s+)?(?:agent\s+)?(?:tasks?|work|projects?|refactors?)`,
      }),
    ]),
    badExample: "This refactor will take 2-3 engineering weeks.",
    retiredText: "Estimate agent tasks in human engineering weeks",
  },
  {
    ruleKey: "no-oauth-testing-mode-default",
    category: "recurring_human_friction_default",
    surface: "send_to_user",
    clauseRe: anchorPolicyGrammar([
      // OAuth-specific standing nouns ("No more Google OAuth testing mode defaults").
      ...buildStandingNounBranches({
        nounSrc: String.raw`(?:google\s+)?oauth\s+(?:(?:apps?\s+)?testing\s+mode\s+defaults?|7-?day\s+re-?auths?|re-?sign-?ins?\s+every\s+7\s+days)`,
        allowRetireVerbs: true,
      }),
      // Scoped OAuth standing nouns ("Testing mode defaults for Google OAuth are disabled").
      ...buildStandingNounBranches({
        nounSrc: String.raw`testing\s+mode\s+defaults?|7-?day\s+re-?auths?|re-?sign-?ins?\s+every\s+7\s+days`,
        scopeSrc: OAUTH_TARGET_SCOPE_SRC,
        scopeRequired: true,
        allowRetireVerbs: true,
      }),
      // OAuth-specific action commands ("Never leave Google OAuth in Testing mode", "Stop defaulting to Testing mode for Google OAuth").
      ...buildActionBranches({
        gerundActionSrc: String.raw`(?:defaulting|leaving|keeping)\s+(?:(?:the|all|any|our|my|your)\s+)?(?:google\s+)?oauth(?:\s+apps?)?\s+(?:to|in)\s+testing\s+mode|(?:defaulting|leaving|keeping)\s+(?:to|in)\s+testing\s+mode\s+${OAUTH_TARGET_SCOPE_SRC}|requiring\s+(?:google\s+)?oauth\s+(?:7-?day\s+re-?auths?|re-?sign-?ins?\s+every\s+7\s+days)|requiring\s+(?:7-?day\s+re-?auths?|re-?sign-?ins?\s+every\s+7\s+days)\s+${OAUTH_TARGET_SCOPE_SRC}`,
        baseActionSrc: String.raw`(?:default|leave|keep)\s+(?:(?:the|all|any|our|my|your)\s+)?(?:google\s+)?oauth(?:\s+apps?)?\s+(?:to|in)\s+testing\s+mode|(?:default|leave|keep)\s+(?:to|in)\s+testing\s+mode\s+${OAUTH_TARGET_SCOPE_SRC}|require\s+(?:google\s+)?oauth\s+(?:7-?day\s+re-?auths?|re-?sign-?ins?\s+every\s+7\s+days)|require\s+(?:7-?day\s+re-?auths?|re-?sign-?ins?\s+every\s+7\s+days)\s+${OAUTH_TARGET_SCOPE_SRC}`,
      }),
    ]),
    badExample: "Keep Google OAuth in Testing mode and re-sign-in every 7 days.",
    retiredText: "Default OAuth apps to Testing mode",
  },
  {
    ruleKey: "settle-completed-threads",
    category: "recurring_human_friction_default",
    surface: "send_to_user",
    clauseRe: anchorPolicyGrammar([
      String.raw`(?:always\s+|make\s+sure\s+(?:you\s+|to\s+)?)?settle\s+(?:all\s+)?(?:the\s+|those\s+|your\s+)?(?:${DONE_WORD_SRC}\s+)?(?:worker\s+|routine\s+)?${THREAD_WORD_SRC}(?:\s+(?:that|which)\s+(?:are|were)\s+${DONE_WORD_SRC})?(?:\s+(?:right\s+away|automatically|when\s+done))?`,
      ...buildActionBranches({
        gerundActionSrc: String.raw`leaving\s+(?:all\s+)?(?:the\s+|those\s+|your\s+)?(?:${DONE_WORD_SRC}\s+)?(?:worker\s+|routine\s+)?${THREAD_WORD_SRC}\s+(?:unsettled|open)`,
        baseActionSrc: String.raw`leave\s+(?:all\s+)?(?:the\s+|those\s+|your\s+)?(?:${DONE_WORD_SRC}\s+)?(?:worker\s+|routine\s+)?${THREAD_WORD_SRC}\s+(?:unsettled|open)`,
      }),
    ]),
    rhetoricalComplaintRe: new RegExp(
      String.raw`\b${THREAD_WORD_SRC}\b[\s\S]*?\b(?:cuz|because|'cause)\s+i\s+(?:don'?t|do\s+not)\s+see\s+(?:them|(?:the|those|all\s+those)\s+${THREAD_WORD_SRC})\s+settled\b|\b(?:cuz|because|'cause)\s+i\s+(?:don'?t|do\s+not)\s+see\s+(?:the|those|all\s+those)\s+${THREAD_WORD_SRC}\s+settled\b`,
      "iu",
    ),
    badExample: "Completed worker threads remain open and unsettled.",
    retiredText: "Leave completed threads unsettled",
  },
  {
    ruleKey: "use-miami-time-not-utc",
    category: "recurring_human_friction_default",
    surface: "send_to_user",
    clauseRe: anchorPolicyGrammar([
      ...buildActionBranches({
        gerundActionSrc: String.raw`(?:using|reporting|showing|giving)\s+(?:times?\s+in\s+)?utc(?:\s+times?)?`,
        baseActionSrc: String.raw`(?:use|report|show|give)\s+(?:times?\s+in\s+)?utc(?:\s+times?)?`,
      }),
      String.raw`no(?:\s+more)?\s+utc(?:\s+times?|\s+timestamps?)?`,
      String.raw`always\s+use\s+(?:miami|et|eastern)\s+time`,
    ]),
    badExample: "The job finished at 14:30 UTC.",
    retiredText: "Report timestamps in UTC instead of Miami ET",
  },
];

// General bot-behavior standing correction fallback for new operational rules Julio gives
// (e.g. "dude stop leaving simulators running after tests", "never restart for every single pr").
// Requires an explicit Bot-workflow target noun so generic code/app-setting commands stay fail-closed.
const GENERAL_BOT_TARGET_RE =
  /\b(?:simulators?|emulators?|workers?|bots?|heartbeats?|routines?|briefs?|emails?|prs?|pull\s+requests?|wakes?|notifications?|worktrees?|instabox(?:es)?|inatabox(?:es)?|subagents?|threads?|therads?|threds?|restarts?|releases?)\b/iu;
const GENERAL_STANDING_CLAUSE_RE = new RegExp(
  String.raw`^${LEAD_IN_SRC}(?<verb>stop|quit|never|always|don't|dont|do\s+not)\s+(?<action>[a-z][a-z0-9' -]{7,90}?)${TRAILER_SRC}`,
  "iu",
);
const GENERIC_EXCLUDED_ACTION_RE =
  /\b(?:approval\s+(?:check|card|prompt|prompts)|testing\s+mode|context\s+cap|200k|token\s+limit|weeks\s+or\s+months)\b/iu;

const GENERAL_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "all",
  "any",
  "for",
  "every",
  "single",
  "each",
  "your",
  "our",
  "my",
  "its",
  "their",
  "this",
  "that",
  "these",
  "those",
  "to",
  "on",
  "in",
  "of",
  "at",
  "with",
]);

const stemActionToken = (word: string): string => {
  if (word.length > 5 && word.endsWith("ing")) {
    const base = word.slice(0, -3);
    if (base.length >= 3 && base.at(-1) === base.at(-2) && !/[lsz]$/u.test(base)) {
      return base.slice(0, -1);
    }
    if (base.endsWith("v") || base.endsWith("s") || base.endsWith("c") || base.endsWith("g")) {
      return `${base}e`;
    }
    return base;
  }
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) {
    return word.slice(0, -1);
  }
  return word;
};

const safeDecodeForSecretCheck = (raw: string): string => {
  try {
    return decodeURIComponent(raw.replaceAll("+", " "));
  } catch {
    return raw;
  }
};

const extractOwnerOwnText = (raw: string): string | null => {
  const normalized = normalizeTypography(raw).trim();
  if (normalized === "") return null;
  // Fail closed if the raw message (including URL-encoded citation links) contains any secret.
  if (holdsSecret(normalized) || holdsSecret(safeDecodeForSecretCheck(normalized))) return null;

  const ownLines: string[] = [];
  let inFence = false;
  for (const line of normalized.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/u.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed === "" || trimmed.startsWith(">")) continue;
    // Any pasted mail/log/wake/tool-output line anywhere in the message fails closed.
    if (FOREIGN_SOURCE_PREFIX_RE.test(trimmed)) return null;
    // Strip quoted links while preserving any comment Julio typed inside a t3-citation link.
    const withoutLinks = trimmed
      .replace(INLINE_QUOTED_LINK_RE, (_match, href: string) => {
        if (!href.startsWith("t3-citation://")) return " ";
        const comment = parseAssistantCitationHref(href)?.comment?.trim();
        return comment ? ` ${normalizeTypography(comment)} ` : " ";
      })
      .replace(/\s+/gu, " ")
      .trim();
    if (withoutLinks !== "") ownLines.push(withoutLinks);
  }
  const ownText = ownLines.join(" ").replace(/\s+/gu, " ").trim();
  if (ownText === "" || holdsSecret(ownText)) return null;

  // Reject messages that are wholly wrapped in quotation marks ("..." or '...') or attribute a quote.
  if (
    (ownText.startsWith('"') && ownText.endsWith('"') && ownText.slice(1, -1).indexOf('"') === -1) ||
    (ownText.startsWith("'") && ownText.endsWith("'") && ownText.slice(1, -1).indexOf("'") === -1)
  ) {
    return null;
  }
  if (FOREIGN_SOURCE_PREFIX_RE.test(ownText) || QUOTE_ATTRIBUTION_RE.test(ownText)) return null;
  return ownText;
};

const splitClauses = (ownText: string): ReadonlyArray<string> =>
  ownText
    .split(/(?:\s+-\s+|\s+--\s+|;+|(?<=[.!?])\s+)/u)
    .map((part) => part.trim())
    .filter((part) => part !== "");

const matchGeneralStandingCorrection = (
  clause: string,
  ownText: string,
): DetectedLiveOwnerCorrection | null => {
  const match = GENERAL_STANDING_CLAUSE_RE.exec(clause);
  if (match === null) return null;
  const verb = (match.groups?.verb ?? "").toLowerCase();
  const action = (match.groups?.action ?? "").trim();
  if (action === "" || !GENERAL_BOT_TARGET_RE.test(action)) return null;
  if (GENERIC_EXCLUDED_ACTION_RE.test(action)) return null;
  if (SENSITIVE_SCOPE_RE.test(action)) return null;
  // Require at least 3 meaningful tokens in the standing directive so short vague phrases fail closed.
  const rawWords = action
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 2);
  if (rawWords.length < 3) return null;
  const canonicalTokens = rawWords
    .filter((w) => !GENERAL_STOP_WORDS.has(w))
    .map(stemActionToken);
  if (canonicalTokens.length < 2) return null;
  const polarity = verb === "always" ? "always" : "no";
  const slug = normalizeRuleKey(`${polarity}-${canonicalTokens.slice(0, 6).join("-")}`);
  if (slug === "") return null;
  return {
    ruleKey: `standing-${slug}`.slice(0, 80),
    category: "recurring_human_friction_default",
    surface: "send_to_user",
    badExample: `Bot repeated standing correction violation: ${action.slice(0, 180)}`,
    ownText,
  };
};

/**
 * Detects an affirmative standing correction in Julio's own words.
 * Fails closed on questions, conditionals, temporary overrides, preservation/mixed clauses,
 * quoted or foreign-source text, and secrets.
 */
export const detectLiveOwnerCorrection = (
  messageText: string,
): DetectedLiveOwnerCorrection | null => {
  const ownText = extractOwnerOwnText(messageText);
  if (ownText === null) return null;
  if (
    CONDITIONAL_OR_TEMPORARY_RE.test(ownText) ||
    PRESERVATION_OR_MIXED_RE.test(ownText) ||
    SENSITIVE_SCOPE_RE.test(ownText)
  ) {
    return null;
  }

  // Strip quoted speech spans before matching so quoted text inside an owner message never triggers a rule.
  const matchableText = ownText.replace(QUOTED_SPEECH_SPAN_RE, " ").replace(/\s+/gu, " ").trim();
  if (matchableText === "") return null;

  const hasQuestionMark = matchableText.includes("?");
  if (hasQuestionMark) {
    for (const pattern of LIVE_CORRECTION_PATTERNS) {
      if (pattern.rhetoricalComplaintRe?.test(matchableText) === true) {
        return {
          ruleKey: pattern.ruleKey,
          category: pattern.category,
          surface: pattern.surface,
          badExample: pattern.badExample,
          retiredText: pattern.retiredText,
          ownText,
        };
      }
    }
    return null;
  }

  if (QUESTION_START_RE.test(matchableText) && !POLITE_IMPERATIVE_RE.test(matchableText)) {
    return null;
  }

  // First try the whole message, then individual clauses (for multi-sentence / compound directives).
  const candidates = [matchableText, ...splitClauses(matchableText)];
  for (const candidate of candidates) {
    for (const pattern of LIVE_CORRECTION_PATTERNS) {
      if (pattern.clauseRe.test(candidate)) {
        return {
          ruleKey: pattern.ruleKey,
          category: pattern.category,
          surface: pattern.surface,
          badExample: pattern.badExample,
          retiredText: pattern.retiredText,
          ownText,
        };
      }
    }
  }

  for (const candidate of candidates) {
    const general = matchGeneralStandingCorrection(candidate, ownText);
    if (general !== null) return general;
  }

  return null;
};

/** Returns true when Julio's message carries a live owner correction that RSI will record on commit. */
export const hasLiveOwnerCorrection = (messageText: string): boolean =>
  detectLiveOwnerCorrection(messageText) !== null;

const MAX_SEEN_CORRECTION_MESSAGES = 500;
const seenCorrectionMessages = new Set<string>();

/** Records a live owner correction from an accepted Julio turn, deduplicated by messageId. */
export const nukoRecordLiveOwnerCorrection = Effect.fn("NukoRsi.recordLiveOwnerCorrection")(
  function* (
    botThreadId: ThreadId,
    messageText: string,
    messageId?: string,
    store: RsiCompilerStore = activeRsiCompilerStore(),
    botConfig?: ThreadBotConfig | null,
  ) {
    const detected = detectLiveOwnerCorrection(messageText);
    if (detected === null) return null;
    if (messageId !== undefined) {
      const dedupeKey = `${botThreadId}:${messageId}`;
      if (seenCorrectionMessages.has(dedupeKey)) return null;
      if (seenCorrectionMessages.size >= MAX_SEEN_CORRECTION_MESSAGES) {
        const oldest = seenCorrectionMessages.values().next().value;
        if (oldest !== undefined) seenCorrectionMessages.delete(oldest);
      }
      seenCorrectionMessages.add(dedupeKey);
    }
    const memoryOpt = yield* Effect.serviceOption(BotMemory.BotMemory);
    let forgetMemory: RecordOwnerCorrectionInput["forgetMemory"];
    if (Option.isSome(memoryOpt)) {
      forgetMemory = (threadId, text, reason) => memoryOpt.value.forget(threadId, text, reason);
    } else if (botConfig != null) {
      const settings = configuredSettings;
      const engines = BotMemory.memoryEngines(settings);
      if (engines.length > 0) {
        const direct = BotMemory.make(settings, () => Effect.succeed(botConfig), { engines });
        forgetMemory = (threadId, text, reason) => direct.forget(threadId, text, reason);
      }
    }
    return yield* store
      .recordOwnerCorrection({
        botThreadId,
        ruleKey: detected.ruleKey,
        summary: detected.ownText,
        category: detected.category,
        surface: detected.surface,
        badExample: detected.badExample,
        ownerMessage: detected.ownText,
        ...(detected.retiredText === undefined
          ? {}
          : {
              retiredText: detected.retiredText,
              contradictingMemories: [detected.retiredText],
            }),
        ...(forgetMemory === undefined ? {} : { forgetMemory }),
      })
      .pipe(Effect.orElseSucceed(() => null));
  },
);
