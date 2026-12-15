import { parseAssistantCitationHref, ThreadId, type ThreadBotConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as BotMemory from "../memory/BotMemory.ts";
import { configuredSettings } from "../memory/config.ts";
import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";
import {
  canonicalStandingRuleKey,
  canonicalStandingTokens,
  findMatchingLiveCorrectionSnippet,
  FOREIGN_SOURCE_PREFIX_RE,
  normalizeTypography,
  synthesizeStandingBadExample,
} from "./standingGuard.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./store.ts";
import { nukoOwnerTimeZone, renderOwnerText } from "../owner.ts";

export type CorrectionTier = "warn" | "block_and_tombstone" | "hard_guard";

export type RegressionSurface = "thread_launch" | "bot_ask" | "send_to_user" | "bot_message";

export type RsiViolationCode =
  | "context_cap_policy"
  | "fresh_worker_context_rot"
  | "unrequested_approval"
  | "ci_runner_visibility"
  | "human_time_estimate"
  | "unverified_live_status"
  | "false_owner_rule_attribution"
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
  canonicalStandingRuleKey(
    key
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, "_")
      .replace(/^_+|_+$/gu, "")
      .slice(0, 80),
  );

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
  // Codes from before the owner setting name the owner after the first owner.
  yield* sql`
    UPDATE nuko_correction_events SET category = 'false_owner_rule_attribution'
    WHERE category = 'false_julio_rule_attribution'
  `;
  yield* sql`
    UPDATE nuko_regression_cases SET expected_code = 'false_owner_rule_attribution'
    WHERE expected_code = 'false_julio_rule_attribution'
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
    events.filter(
      (event) =>
        event.botThreadId === botThreadId &&
        canonicalStandingRuleKey(event.ruleKey) === normalizedKey,
    ).length;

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
      const key = canonicalStandingRuleKey(event.ruleKey);
      counts.set(key, (counts.get(key) ?? 0) + 1);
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

const INLINE_QUOTED_LINK_RE = /\[[^\]]*\]\(((?:t3-citation|t3-context):\/\/[^)]+)\)/gu;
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
  /** Read per detection when it depends on the owner. */
  readonly retiredText: string | (() => string);
  readonly clauseRe: RegExp | (() => RegExp);
  /** Optional whole-message matcher for rhetorical defect complaints that contain a `?`. */
  readonly rhetoricalComplaintRe?: RegExp;
}

/**
 * The owner's local time as the retired UTC rule names it: "Miami ET" on America/New_York (the owner's
 * installs, as before), else Intl's generic zone name ("PT", "Spain Time"), or "local time" on a
 * server kept in UTC. With no zone given, the configured owner's zone (this machine's zone when none
 * is set).
 */
export const localTimeLabel = (zone: string = nukoOwnerTimeZone()): string => {
  if (zone === "America/New_York") return "Miami ET";
  if (/^(?:UTC|GMT|Etc\/)/u.test(zone)) return "local time";
  return (
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortGeneric" })
      .formatToParts(0)
      .find((part) => part.type === "timeZoneName")?.value ?? "local time"
  );
};

// "always use Miami time" and the like; another zone's own name counts too ("always use PT").
export const localTimeLabelSrc = (zone: string = nukoOwnerTimeZone()): string =>
  zone === "America/New_York"
    ? ""
    : `|${localTimeLabel(zone)
        .toLowerCase()
        .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
        .replace(/\s+/gu, String.raw`\s+`)}${String.raw`(?:\s+time)?`}`;

// The UTC rule as main wrote it for America/New_York. Tombstones match rule text exactly, so an
// owner whose zone is America/New_York keeps this literal text (and its pattern) on every host.
const UTC_RETIRED_TEXT_MIAMI = "Report timestamps in UTC instead of Miami ET";
const keepsMiamiUtcRule = (zone: string): boolean => zone === "America/New_York";

/** The retired UTC rule's text: the Miami literal on America/New_York, else the zone's. */
export const utcRetiredText = (zone: string = nukoOwnerTimeZone()): string =>
  keepsMiamiUtcRule(zone)
    ? UTC_RETIRED_TEXT_MIAMI
    : `Report timestamps in UTC instead of ${localTimeLabel(zone)}`;

const utcClauseRe = (zoneSrc: string) =>
  anchorPolicyGrammar([
    ...buildActionBranches({
      gerundActionSrc: String.raw`(?:using|reporting|showing|giving)\s+(?:times?\s+in\s+)?utc(?:\s+times?)?`,
      baseActionSrc: String.raw`(?:use|report|show|give)\s+(?:times?\s+in\s+)?utc(?:\s+times?)?`,
    }),
    String.raw`no(?:\s+more)?\s+utc(?:\s+times?|\s+timestamps?)?`,
    zoneSrc === ""
      ? String.raw`always\s+use\s+(?:miami|et|eastern)\s+time`
      : String.raw`always\s+use\s+(?:${zoneSrc.replace(/^\|/, "")})`,
  ]);
const UTC_CLAUSE_RE_MIAMI = utcClauseRe("");

/** The clause pattern for the owner's current zone; built per check so a zone change applies. */
const utcClauseReForOwner = (): RegExp => utcClauseRe(localTimeLabelSrc());

const resolvePattern = <A>(value: A | (() => A)): A =>
  typeof value === "function" ? (value as () => A)() : value;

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
    retiredText: "Ask {{owner}} for approval before running routine tasks",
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
    clauseRe: () =>
      keepsMiamiUtcRule(nukoOwnerTimeZone()) ? UTC_CLAUSE_RE_MIAMI : utcClauseReForOwner(),
    badExample: "The job finished at 14:30 UTC.",
    retiredText: () => utcRetiredText(),
  },
];

// General bot-behavior standing correction fallback for new operational rules the owner gives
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
    // Strip quoted links while preserving any comment the owner typed inside a t3-citation link.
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
    (ownText.startsWith('"') &&
      ownText.endsWith('"') &&
      ownText.slice(1, -1).indexOf('"') === -1) ||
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

export function isCorrectionFeedback(messageText: string, rejectedChoice: boolean): boolean {
  const ownText = extractOwnerOwnText(messageText);
  if (ownText === null || CONDITIONAL_OR_TEMPORARY_RE.test(ownText)) return false;
  const text = ownText.replace(QUOTED_SPEECH_SPAN_RE, " ").trim();
  return (
    (rejectedChoice &&
      /^(?:no[,! ]+)?(?:use|open|switch to|not|why|stop|don't|do not|never)\b/iu.test(text)) ||
    /^i already (?:told|asked) you (?:not )?to \S/iu.test(text) ||
    /^you(?:'re| are| keep) (?:still )?using (?:old|stale|outdated) (?:information|info|facts|data)\b/iu.test(
      text,
    ) ||
    /^why are you asking (?:me )?[^?]{0,100}\?\s*i already approved\b/iu.test(text) ||
    /^stop asking (?:me )?for approval[.!]*$/iu.test(text)
  );
}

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
  const canonicalTokens = canonicalStandingTokens(action);
  if (canonicalTokens.length < 2) return null;
  const polarity = verb === "always" ? "always" : "no";
  const slug = normalizeRuleKey(`${polarity}-${canonicalTokens.slice(0, 6).join("-")}`);
  if (slug === "") return null;
  return {
    ruleKey: `standing-${slug}`.slice(0, 80),
    category: "recurring_human_friction_default",
    surface: "send_to_user",
    badExample: synthesizeStandingBadExample(polarity, action),
    ownText,
  };
};

/**
 * Detects an affirmative standing correction in the owner's own words.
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
          retiredText: renderOwnerText(resolvePattern(pattern.retiredText)),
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
      if (resolvePattern(pattern.clauseRe).test(candidate)) {
        return {
          ruleKey: pattern.ruleKey,
          category: pattern.category,
          surface: pattern.surface,
          badExample: pattern.badExample,
          retiredText: renderOwnerText(resolvePattern(pattern.retiredText)),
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

/** Returns true when the owner's message carries a live owner correction that RSI will record on commit. */
export const hasLiveOwnerCorrection = (messageText: string): boolean =>
  detectLiveOwnerCorrection(messageText) !== null;

export interface PriorCorrectionHistoryMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly streaming?: boolean | undefined;
}

export interface RecordLiveOwnerCorrectionOptions {
  readonly priorBotOutput?: string | undefined;
  readonly history?:
    | ReadonlyArray<PriorCorrectionHistoryMessage>
    | Effect.Effect<ReadonlyArray<PriorCorrectionHistoryMessage>>
    | undefined;
  readonly sql?: SqlClient.SqlClient | undefined;
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const decodeJsonObject = (raw: string): Record<string, unknown> | null => {
  const decoded = decodeUnknownJson(raw);
  if (Option.isNone(decoded) || typeof decoded.value !== "object" || decoded.value === null) {
    return null;
  }
  return decoded.value as Record<string, unknown>;
};

interface CapturedBotOutputCandidate {
  readonly text: string;
  readonly surface?: RegressionSurface | undefined;
}

const BOT_OUTPUT_TURN_ITEM_TYPES = [
  "assistant_message",
  "dynamic_tool",
  "command_execution",
  "subagent",
  "user_input_request",
  "approval_request",
  "file_change",
] as const;

const compactToolInput = (value: unknown, depth = 0): string => {
  if (value === null || value === undefined || depth > 3) return "";
  if (typeof value === "string") return value.trim().slice(0, 300);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, 6)
      .map((entry) => compactToolInput(entry, depth + 1))
      .filter((entry) => entry !== "")
      .join(", ")
      .slice(0, 400);
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .slice(0, 8)
      .map(([k, v]) => {
        const rendered = compactToolInput(v, depth + 1);
        return rendered === "" ? "" : `${k}=${rendered}`;
      })
      .filter((entry) => entry !== "")
      .join(", ")
      .slice(0, 500);
  }
  return "";
};

const extractCandidateFromTurnItem = Effect.fn("NukoRsi.extractCandidateFromTurnItem")(function* (
  botThreadId: ThreadId,
  row: { readonly type: string; readonly payload_json: string },
  sql: SqlClient.SqlClient,
): Effect.fn.Return<CapturedBotOutputCandidate | null> {
  if (holdsSecret(row.payload_json)) return null;
  const parsed = decodeJsonObject(row.payload_json);
  if (parsed === null) return null;

  switch (row.type) {
    case "assistant_message": {
      let text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      if (text === "" && typeof parsed.messageId === "string") {
        const msgRows = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_messages
          WHERE thread_id = ${botThreadId} AND message_id = ${parsed.messageId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        const msgJson = msgRows[0]?.payload_json;
        if (msgJson !== undefined && !holdsSecret(msgJson)) {
          const msg = decodeJsonObject(msgJson);
          if (msg !== null && typeof msg.text === "string") text = msg.text.trim();
        }
      }
      return text === "" || holdsSecret(text) ? null : { text, surface: "send_to_user" };
    }
    case "dynamic_tool": {
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName.trim() : "";
      const shortName = toolName.includes("__")
        ? toolName.slice(toolName.lastIndexOf("__") + 2)
        : toolName;
      const input =
        typeof parsed.input === "object" && parsed.input !== null
          ? (parsed.input as Record<string, unknown>)
          : null;
      if (shortName === "send_to_user" && input !== null && typeof input.message === "string") {
        const text = input.message.trim();
        return text === "" || holdsSecret(text) ? null : { text, surface: "send_to_user" };
      }
      if ((shortName === "t3_thread_launch" || shortName === "delegate_task") && input !== null) {
        const raw =
          typeof input.message === "string"
            ? input.message
            : typeof input.prompt === "string"
              ? input.prompt
              : typeof input.brief === "string"
                ? input.brief
                : typeof input.task === "string"
                  ? input.task
                  : "";
        const text = raw.trim();
        return text === "" || holdsSecret(text) ? null : { text, surface: "thread_launch" };
      }
      if (shortName === "t3_bot_ask" && input !== null && typeof input.question === "string") {
        const parts = [input.question.trim()];
        if (Array.isArray(input.options)) {
          for (const opt of input.options) {
            if (
              typeof opt === "object" &&
              opt !== null &&
              typeof (opt as { label?: unknown }).label === "string"
            ) {
              const label = (opt as { label: string }).label.trim();
              const detail =
                typeof (opt as { detail?: unknown }).detail === "string"
                  ? (opt as { detail: string }).detail.trim()
                  : "";
              parts.push(detail === "" ? label : `${label}: ${detail}`);
            }
          }
        }
        const text = parts.filter((p) => p !== "").join("\n");
        return text === "" || holdsSecret(text) ? null : { text, surface: "bot_ask" };
      }
      if (shortName === "t3_bot_message" && input !== null && typeof input.message === "string") {
        const text = input.message.trim();
        return text === "" || holdsSecret(text) ? null : { text, surface: "bot_message" };
      }
      const summary = compactToolInput(parsed.input);
      const text =
        toolName === "" ? summary : summary === "" ? toolName : `${toolName}: ${summary}`;
      return text === "" || holdsSecret(text) ? null : { text };
    }
    case "command_execution": {
      const text = typeof parsed.input === "string" ? parsed.input.trim() : "";
      return text === "" || holdsSecret(text) ? null : { text };
    }
    case "subagent": {
      const text = typeof parsed.prompt === "string" ? parsed.prompt.trim() : "";
      return text === "" || holdsSecret(text) ? null : { text, surface: "thread_launch" };
    }
    case "user_input_request": {
      const questions = Array.isArray(parsed.questions)
        ? parsed.questions
            .map((q) =>
              typeof q === "object" &&
              q !== null &&
              typeof (q as { question?: unknown }).question === "string"
                ? (q as { question: string }).question.trim()
                : "",
            )
            .filter((q) => q !== "")
        : [];
      const text = questions.join("\n");
      return text === "" || holdsSecret(text) ? null : { text, surface: "bot_ask" };
    }
    case "approval_request": {
      const text = [parsed.prompt, parsed.reason]
        .filter((v): v is string => typeof v === "string" && v.trim() !== "")
        .map((v) => v.trim())
        .join(" - ");
      return text === "" || holdsSecret(text) ? null : { text, surface: "bot_ask" };
    }
    case "file_change": {
      const fileName = typeof parsed.fileName === "string" ? parsed.fileName.trim() : "";
      const newStr = typeof parsed.newStr === "string" ? parsed.newStr.trim().slice(0, 300) : "";
      const text = fileName === "" ? "" : newStr === "" ? fileName : `${fileName}: ${newStr}`;
      return text === "" || holdsSecret(text) ? null : { text };
    }
    default:
      return null;
  }
});

const capturePriorOffendingBotOutput = Effect.fn("NukoRsi.capturePriorOffendingBotOutput")(
  function* (input: {
    readonly botThreadId: ThreadId;
    readonly messageId?: string | undefined;
    readonly detected: DetectedLiveOwnerCorrection;
    readonly options?: RecordLiveOwnerCorrectionOptions | undefined;
  }): Effect.fn.Return<CapturedBotOutputCandidate | null> {
    const candidates: Array<CapturedBotOutputCandidate> = [];

    if (
      input.options?.priorBotOutput !== undefined &&
      input.options.priorBotOutput.trim() !== "" &&
      !holdsSecret(input.options.priorBotOutput)
    ) {
      candidates.push({ text: input.options.priorBotOutput.trim() });
    }

    const sqlOpt =
      input.options?.sql !== undefined
        ? Option.some(input.options.sql)
        : yield* Effect.serviceOption(SqlClient.SqlClient);

    let sawTurnItems = false;
    if (candidates.length === 0 && Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const anchorOrdinal =
        input.messageId === undefined
          ? undefined
          : (yield* sql<{ readonly ordinal: number }>`
              SELECT ordinal FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${input.botThreadId}
                AND type = 'user_message'
                AND json_extract(payload_json, '$.messageId') = ${input.messageId}
              ORDER BY ordinal DESC
              LIMIT 1
            `.pipe(Effect.orElseSucceed(() => [])))[0]?.ordinal;

      const itemRows = yield* sql<{
        readonly type: string;
        readonly run_id: string | null;
        readonly payload_json: string;
      }>`
        SELECT type, run_id, payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${input.botThreadId}
          AND (${sql.in("type", BOT_OUTPUT_TURN_ITEM_TYPES)} OR type = 'user_message')
          ${anchorOrdinal === undefined ? sql`` : sql`AND ordinal < ${anchorOrdinal}`}
        ORDER BY ordinal DESC
        LIMIT 12
      `.pipe(Effect.orElseSucceed(() => []));

      // Skip consecutive user messages right before the correction (double-texting), then take
      // Bot outputs strictly from the immediately preceding Bot segment (never crossing a steer).
      const recentRows: Array<{
        readonly type: string;
        readonly run_id: string | null;
        readonly payload_json: string;
      }> = [];
      let latestRunId: string | null = null;
      for (const row of itemRows) {
        if (row.type === "user_message") {
          if (recentRows.length > 0) break;
          continue;
        }
        if (recentRows.length === 0) {
          latestRunId = row.run_id;
        } else if (latestRunId !== null && row.run_id !== latestRunId) {
          break;
        } else if (latestRunId === null && recentRows.length >= 2) {
          break;
        }
        recentRows.push(row);
        if (recentRows.length >= 6) break;
      }
      sawTurnItems = recentRows.length > 0;

      for (const row of recentRows) {
        const candidate = yield* extractCandidateFromTurnItem(input.botThreadId, row, sql);
        if (candidate !== null) candidates.push(candidate);
      }
    }

    if (!sawTurnItems && candidates.length === 0 && input.options?.history !== undefined) {
      const resolved = Effect.isEffect(input.options.history)
        ? yield* input.options.history.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<PriorCorrectionHistoryMessage>),
          )
        : input.options.history;
      const end =
        input.messageId === undefined
          ? -1
          : resolved.findIndex((entry) => entry.id === input.messageId);
      const before = end === -1 ? resolved : resolved.slice(0, end);
      const lastBot = before.findLast(
        (entry) => entry.role === "assistant" && entry.text.trim() !== "",
      );
      if (lastBot !== undefined && !holdsSecret(lastBot.text)) {
        candidates.push({ text: lastBot.text.trim(), surface: "send_to_user" });
      }
    }

    if (!sawTurnItems && candidates.length === 0 && Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const msgRows = yield* (
        input.messageId === undefined
          ? sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${input.botThreadId} AND role = 'assistant'
              ORDER BY created_at DESC, message_id DESC
              LIMIT 1
            `
          : sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${input.botThreadId}
                AND role = 'assistant'
                AND message_id <> ${input.messageId}
                AND (
                  NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages
                    WHERE thread_id = ${input.botThreadId} AND message_id = ${input.messageId}
                  )
                  OR created_at <= (
                    SELECT created_at FROM orchestration_v2_projection_messages
                    WHERE thread_id = ${input.botThreadId} AND message_id = ${input.messageId}
                    LIMIT 1
                  )
                )
              ORDER BY created_at DESC, message_id DESC
              LIMIT 1
            `
      ).pipe(Effect.orElseSucceed(() => []));
      const payloadJson = msgRows[0]?.payload_json;
      if (payloadJson !== undefined && !holdsSecret(payloadJson)) {
        const parsed = decodeJsonObject(payloadJson);
        if (
          parsed !== null &&
          typeof parsed.text === "string" &&
          parsed.text.trim() !== "" &&
          !holdsSecret(parsed.text)
        ) {
          candidates.push({ text: parsed.text.trim(), surface: "send_to_user" });
        }
      }
    }

    for (const candidate of candidates) {
      const snippet = findMatchingLiveCorrectionSnippet(
        input.detected.ruleKey,
        input.detected.badExample,
        candidate.text,
      );
      if (snippet !== null) {
        return { text: snippet, surface: candidate.surface };
      }
    }
    return null;
  },
);

const MAX_SEEN_CORRECTION_MESSAGES = 500;
const seenCorrectionMessages = new Set<string>();

/** Records a live owner correction from an accepted owner turn, deduplicated by messageId. */
export const nukoRecordLiveOwnerCorrection = Effect.fn("NukoRsi.recordLiveOwnerCorrection")(
  function* (
    botThreadId: ThreadId,
    messageText: string,
    messageId?: string,
    store: RsiCompilerStore = activeRsiCompilerStore(),
    botConfig?: ThreadBotConfig | null,
    options?: RecordLiveOwnerCorrectionOptions,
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
    const captured = yield* capturePriorOffendingBotOutput({
      botThreadId,
      messageId,
      detected,
      options,
    });
    const existingCase =
      captured === null
        ? store
            .listRegressionCases(botThreadId)
            .find(
              (entry) =>
                canonicalStandingRuleKey(entry.ruleKey) === normalizeRuleKey(detected.ruleKey),
            )
        : undefined;
    const resolvedBadExample = captured?.text ?? existingCase?.badExample ?? detected.badExample;
    const resolvedSurface =
      detected.ruleKey.startsWith("standing-") && captured?.surface !== undefined
        ? captured.surface
        : (existingCase?.surface ?? detected.surface);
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
        surface: resolvedSurface,
        badExample: resolvedBadExample,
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
