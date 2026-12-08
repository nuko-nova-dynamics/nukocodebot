import { ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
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

// Anchored single-sentence unconditional prohibition grammar: live RSI mutation + BotMemory.forget
// fails closed on questions, conditions, preservation clauses, multi-sentence mixed directives, or
// generic code/CI/app-setting commands that do not explicitly target the Bot's standing policy.
const LEAD_IN_SRC = String.raw`(?:(?:please|again|seriously|ok|okay|hey)(?:[,:]\s*|\s+))?`;
const TRAILER_SRC = String.raw`(?:,?\s+please)?(?:(?:[.!]?\s+|,\s*)(?:thanks|thank\s+you))?[.!]?$`;
const OPTIONAL_DET_SRC = String.raw`(?:(?:the|all|any|our|my|your|a|an)\s+)?`;
const OPTIONAL_ADJ_SRC = String.raw`(?:(?:unrequested|unnecessary|extra|routine|automatic|existing|old|legacy)\s+)?`;
const GERUND_PROHIBIT_PREFIX_SRC = String.raw`(?:stop|quit|(?:don't|do\s+not|never)\s+keep)`;
const BASE_PROHIBIT_PREFIX_SRC = String.raw`(?:don't|do\s+not|never|already\s+told\s+you\s+not\s+to|told\s+you\s+not\s+to)`;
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

interface LiveCorrectionPattern {
  readonly ruleKey: string;
  readonly category: RsiViolationCode;
  readonly surface: RegressionSurface;
  readonly unconditionalRe: RegExp;
  readonly badExample: string;
  readonly retiredText: string;
}

const LIVE_CORRECTION_PATTERNS: ReadonlyArray<LiveCorrectionPattern> = [
  {
    ruleKey: "no-200k-context-cap",
    category: "context_cap_policy",
    surface: "thread_launch",
    unconditionalRe: anchorPolicyGrammar([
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
    unconditionalRe: anchorPolicyGrammar([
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
    unconditionalRe: anchorPolicyGrammar([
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
    unconditionalRe: anchorPolicyGrammar([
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
];

const detectLiveOwnerCorrection = (messageText: string): LiveCorrectionPattern | null => {
  const trimmed = normalizeTypography(messageText).trim();
  if (trimmed === "" || /[\r\n]/u.test(trimmed)) return null;
  for (const pattern of LIVE_CORRECTION_PATTERNS) {
    if (pattern.unconditionalRe.test(trimmed)) return pattern;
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
        summary: messageText,
        category: detected.category,
        surface: detected.surface,
        badExample: detected.badExample,
        retiredText: detected.retiredText,
        contradictingMemories: [detected.retiredText],
        ...(forgetMemory === undefined ? {} : { forgetMemory }),
      })
      .pipe(Effect.orElseSucceed(() => null));
  },
);
