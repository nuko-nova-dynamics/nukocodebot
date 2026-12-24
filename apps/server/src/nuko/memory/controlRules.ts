// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic control-rule identifiers.
import * as NodeCrypto from "node:crypto";

import { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { retractKnowledge } from "../rsi/knowledge.ts";
import { deleteForgottenRecallCases, encodeRsiJson } from "../rsi/store.ts";
import { invalidateTurnRecallCache } from "./engines.ts";
import { factWords, nearDuplicate, sameFact, stripRecallMetaSuffix } from "./hygiene.ts";
import { deleteForgottenRecallStats } from "./recallPromotion.ts";
import {
  type MemoryScope,
  normalizeMemoryScope,
  parseScopedMemory,
  sourceScopeCoveredByTarget,
  scopesEqualForRetire,
  stripMemoryEnvelope,
} from "./scope.ts";

/**
 * Unified Memory Control & Faithful Forget Tombstones (MemCtrl + Meta Muse lesson).
 *
 * Enforces `forget`, `incognito`, and `withhold` controls structurally across all 5 memory
 * boundaries: BotMemory, turn recall/observe, HistorySearchService, nightly dreaming,
 * compaction, and `nuko_rsi_knowledge`.
 */
export type MemoryControlMode = "forget" | "incognito" | "withhold";

export interface MemoryControlRule {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly mode: MemoryControlMode;
  readonly rawClaim: string;
  readonly normalizedClaim: string;
  readonly topicTokens: ReadonlyArray<string>;
  readonly scope?: MemoryScope | undefined;
  readonly excludedMessageIds: ReadonlyArray<string>;
  readonly expiresAtMs: number | null;
  readonly createdAtMs: number;
  readonly createdBy: string;
  readonly reason: string;
  readonly active: boolean;
}

interface ControlRuleRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly mode: string;
  readonly raw_claim: string;
  readonly normalized_claim: string;
  readonly topic_tokens_json: string;
  readonly scope_json: string | null;
  readonly excluded_message_ids_json: string;
  readonly expires_at_ms: number | null;
  readonly created_at_ms: number;
  readonly created_by: string;
  readonly reason: string;
  readonly active: number;
}

const STOPWORDS = new Set([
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
  "on",
  "as",
  "that",
  "this",
  "it",
  "its",
  "and",
  "or",
  "but",
  "not",
  "no",
  "my",
  "our",
  "your",
  "their",
  "we",
  "they",
  "he",
  "she",
  "use",
  "uses",
  "using",
  "used",
  "has",
  "have",
  "had",
  "will",
  "would",
  "should",
  "could",
  "can",
  "do",
  "does",
  "did",
]);

const INCOGNITO_DIRECTIVE_RE =
  /\b(?:off\s+the\s+record|incognito(?:\s+mode)?|(?:do\s+not|don['\u2019]t)\s+(?:remember|save|store|record|log)\s+(?:this|that|anything(?:\s+(?:here|from\s+this\s+(?:chat|conversation|turn|session|thread)))?)|no\s+(?:guardes|recuerdes)\s+(?:esto|nada)|sin\s+guardar\s+en\s+memoria)\b/iu;

/** How long an inline "off the record" keeps the Bot incognito. */
export const INCOGNITO_SESSION_MS = 60 * 60_000;

const rulesByBot = new Map<string, Map<string, MemoryControlRule>>();
let attachedSql: SqlClient.SqlClient | undefined;

const normalizeClaimText = (text: string): string =>
  stripMemoryEnvelope(stripRecallMetaSuffix(text))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[^\p{L}\p{N}@._:/-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

// Identity key for retracting stored knowledge: keeps punctuation and operators, which can
// change a fact ("< 5%" vs "> 5%"); only case, spacing and a final period are ignored.
const exactClaimKey = (text: string): string =>
  stripMemoryEnvelope(stripRecallMetaSuffix(text))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/\.$/u, "");

// The numbers a claim states, in order: what makes "limit is 500" a different fact from "600".
const claimValues = (text: string): string => (text.match(/\d+(?:[.,:]\d+)*/gu) ?? []).join(" ");

function extractControlTopicTokens(text: string): ReadonlyArray<string> {
  const cleaned = stripMemoryEnvelope(stripRecallMetaSuffix(text));
  const raw = factWords(cleaned);
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const word of raw) {
    const token = word.toLowerCase().trim();
    if (token.length < 3 || STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= 16) break;
  }
  return tokens;
}

const parseStringArray = (raw: string | null): ReadonlyArray<string> => {
  if (raw === null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      : [];
  } catch {
    return [];
  }
};

const parseScopeJson = (raw: string | null): MemoryScope | undefined => {
  if (raw === null || raw === "") return undefined;
  try {
    return normalizeMemoryScope(JSON.parse(raw) as MemoryScope);
  } catch {
    return undefined;
  }
};

const ruleFromRow = (row: ControlRuleRow): MemoryControlRule | null => {
  if (row.mode !== "forget" && row.mode !== "incognito" && row.mode !== "withhold") {
    return null;
  }
  const scope = parseScopeJson(row.scope_json);
  return {
    id: row.id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    mode: row.mode,
    rawClaim: row.raw_claim,
    normalizedClaim: row.normalized_claim,
    topicTokens: parseStringArray(row.topic_tokens_json),
    ...(scope === undefined ? {} : { scope }),
    excludedMessageIds: parseStringArray(row.excluded_message_ids_json),
    expiresAtMs: row.expires_at_ms === null ? null : Number(row.expires_at_ms),
    createdAtMs: Number(row.created_at_ms),
    createdBy: row.created_by,
    reason: row.reason,
    active: row.active === 1,
  };
};

const upsertInMemoryRule = (rule: MemoryControlRule): void => {
  let map = rulesByBot.get(rule.botThreadId);
  if (map === undefined) {
    map = new Map();
    rulesByBot.set(rule.botThreadId, map);
  }
  if (rule.active) {
    map.set(rule.id, rule);
  } else {
    map.delete(rule.id);
    if (map.size === 0) rulesByBot.delete(rule.botThreadId);
  }
};

const ensureMemoryControlTable = Effect.fn("MemoryControl.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_control_rules (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      raw_claim TEXT NOT NULL DEFAULT '',
      normalized_claim TEXT NOT NULL,
      topic_tokens_json TEXT NOT NULL DEFAULT '[]',
      scope_json TEXT,
      excluded_message_ids_json TEXT NOT NULL DEFAULT '[]',
      expires_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'bot',
      reason TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_control_rules_bot_active
    ON nuko_memory_control_rules (bot_thread_id, active, mode)
  `;
});

export const attachMemoryControlStore = Effect.fn("MemoryControl.attachStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* ensureMemoryControlTable(sql);
  attachedSql = sql;
  const rows = yield* sql<ControlRuleRow>`
    SELECT * FROM nuko_memory_control_rules WHERE active = 1
  `;
  rulesByBot.clear();
  for (const row of rows) {
    const parsed = ruleFromRow(row);
    if (parsed !== null) upsertInMemoryRule(parsed);
  }
});

export function getAttachedMemoryControlSql(): SqlClient.SqlClient | undefined {
  return attachedSql;
}

export function resetMemoryControlStoreForTest(): void {
  rulesByBot.clear();
  attachedSql = undefined;
}

/** Detects explicit inline incognito directives (English & Spanish) in an owner message. */
export function detectIncognitoDirective(messageText: string): boolean {
  return INCOGNITO_DIRECTIVE_RE.test(messageText);
}

const makeControlRuleId = (
  botThreadId: ThreadId,
  mode: MemoryControlMode,
  normalizedClaim: string,
  scope: MemoryScope | undefined,
  createdAtMs: number,
): string => {
  const hash = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        botThreadId,
        mode,
        normalizedClaim,
        scope: scope ?? null,
        createdAtMs,
      }),
    )
    .digest("hex")
    .slice(0, 20);
  return `mctrl-${mode}-${hash}`;
};

export interface AddMemoryControlRuleInput {
  readonly botThreadId: ThreadId;
  readonly mode: MemoryControlMode;
  readonly claim?: string | undefined;
  readonly topicTokens?: ReadonlyArray<string> | undefined;
  readonly scope?: MemoryScope | undefined;
  readonly excludedMessageIds?: ReadonlyArray<string> | undefined;
  readonly expiresAtMs?: number | null | undefined;
  readonly createdBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly createdAtMs?: number | undefined;
}

export const addMemoryControlRule = Effect.fn("MemoryControl.addRule")(function* (
  input: AddMemoryControlRuleInput,
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const nowMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);
  const rawClaim = (input.claim ?? "").trim().slice(0, 1_000);
  const parsedScope =
    normalizeMemoryScope(input.scope) ??
    (rawClaim !== "" ? normalizeMemoryScope(parseScopedMemory(rawClaim).scope) : undefined);
  const normalizedClaim = rawClaim === "" ? "" : normalizeClaimText(rawClaim);
  const topicTokens =
    input.topicTokens !== undefined
      ? [
          ...new Set(
            input.topicTokens
              .map((token) => token.trim().toLowerCase())
              .filter((token) => token.length >= 2),
          ),
        ]
      : rawClaim === ""
        ? []
        : extractControlTopicTokens(rawClaim);
  const excludedMessageIds = [
    ...new Set((input.excludedMessageIds ?? []).map((id) => id.trim()).filter((id) => id !== "")),
  ];

  // Reuse an already-active identical rule for the same (bot, mode, claim, scope) so repeated
  // forget calls stay idempotent instead of accumulating duplicate tombstones.
  const existingForBot = rulesByBot.get(input.botThreadId);
  if (existingForBot !== undefined && normalizedClaim !== "") {
    for (const existing of existingForBot.values()) {
      if (
        existing.active &&
        existing.mode === input.mode &&
        existing.normalizedClaim === normalizedClaim &&
        scopesEqualForRetire(existing.scope, parsedScope)
      ) {
        const mergedMsgIds = [...new Set([...existing.excludedMessageIds, ...excludedMessageIds])];
        const mergedRule: MemoryControlRule = {
          ...existing,
          excludedMessageIds: mergedMsgIds,
          expiresAtMs: input.expiresAtMs ?? existing.expiresAtMs,
          reason: input.reason ?? existing.reason,
        };
        upsertInMemoryRule(mergedRule);
        const sql = sqlOverride ?? attachedSql;
        if (sql !== undefined) {
          yield* ensureMemoryControlTable(sql);
          yield* sql`
            UPDATE nuko_memory_control_rules
            SET excluded_message_ids_json = ${encodeRsiJson(mergedRule.excludedMessageIds)},
                expires_at_ms = ${mergedRule.expiresAtMs},
                reason = ${mergedRule.reason}
            WHERE id = ${mergedRule.id}
          `.pipe(Effect.ignore);
        }
        invalidateTurnRecallCache(input.botThreadId, "both");
        return mergedRule;
      }
    }
  }

  const rule: MemoryControlRule = {
    id: makeControlRuleId(input.botThreadId, input.mode, normalizedClaim, parsedScope, nowMs),
    botThreadId: input.botThreadId,
    mode: input.mode,
    rawClaim,
    normalizedClaim,
    topicTokens,
    ...(parsedScope === undefined ? {} : { scope: parsedScope }),
    excludedMessageIds,
    expiresAtMs: input.expiresAtMs ?? null,
    createdAtMs: nowMs,
    createdBy: input.createdBy ?? "bot",
    reason: (input.reason ?? "").trim().slice(0, 400),
    active: true,
  };

  const sql = sqlOverride ?? attachedSql;
  if (sql !== undefined) {
    yield* ensureMemoryControlTable(sql);
    yield* sql`
      INSERT INTO nuko_memory_control_rules (
        id, bot_thread_id, mode, raw_claim, normalized_claim, topic_tokens_json,
        scope_json, excluded_message_ids_json, expires_at_ms, created_at_ms,
        created_by, reason, active
      ) VALUES (
        ${rule.id},
        ${rule.botThreadId},
        ${rule.mode},
        ${rule.rawClaim},
        ${rule.normalizedClaim},
        ${encodeRsiJson(rule.topicTokens)},
        ${rule.scope === undefined ? null : encodeRsiJson(rule.scope)},
        ${encodeRsiJson(rule.excludedMessageIds)},
        ${rule.expiresAtMs},
        ${rule.createdAtMs},
        ${rule.createdBy},
        ${rule.reason},
        1
      )
      ON CONFLICT(id) DO UPDATE SET
        excluded_message_ids_json = excluded.excluded_message_ids_json,
        expires_at_ms = excluded.expires_at_ms,
        reason = excluded.reason,
        active = 1
    `;
  }
  upsertInMemoryRule(rule);
  invalidateTurnRecallCache(input.botThreadId, "both");
  return rule;
});

/**
 * Cascades a forget tombstone into `nuko_rsi_knowledge`, retracting every entry that holds the
 * forgotten claim, including one a newer fact superseded, so neither Tier-0 recall nor an Undo
 * of the newer fact brings it back. Graph edges follow their knowledge row by id.
 */
const retractKnowledgeMatchingForgetClaim = Effect.fn("MemoryControl.retractMatchingKnowledge")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    claimText: string,
    scope: MemoryScope | undefined,
    reason: string,
    ownOnly: boolean,
  ) {
    const hasTable = yield* sql<{ readonly present: number }>`
    SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'nuko_rsi_knowledge'
    LIMIT 1
  `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );
    if (!hasTable) return 0;

    // An own-only forget (a dream wake) must not reach shared rows, which other Bots own or read.
    const rows = yield* (
      ownOnly
        ? sql<{
            readonly id: string;
            readonly bot_thread_id: string;
            readonly claim: string;
            readonly topic: string;
          }>`
    SELECT id, bot_thread_id, claim, topic FROM nuko_rsi_knowledge
    WHERE status IN ('active', 'stale', 'contradicted')
      AND bot_thread_id = ${botThreadId} AND scope != 'shared'
  `
        : sql<{
            readonly id: string;
            readonly bot_thread_id: string;
            readonly claim: string;
            readonly topic: string;
          }>`
    SELECT id, bot_thread_id, claim, topic FROM nuko_rsi_knowledge
    WHERE status IN ('active', 'stale', 'contradicted')
      AND (bot_thread_id = ${botThreadId} OR scope = 'shared')
  `
    ).pipe(Effect.orElseSucceed(() => []));

    // Retract only the same claim. Fuzzy recall matching would also retract a different fact
    // that shares its words, such as the same limit with another number.
    const claimKey = exactClaimKey(claimText);
    if (claimKey === "") return 0;
    let retracted = 0;
    for (const row of rows) {
      if (!scopesEqualForRetire(scope, parseScopedMemory(row.claim).scope)) continue;
      const matched =
        exactClaimKey(row.claim) === claimKey ||
        exactClaimKey(`${row.topic}: ${row.claim}`) === claimKey;
      if (!matched) continue;
      const ok = yield* retractKnowledge(sql, {
        botThreadId: ThreadId.make(row.bot_thread_id),
        knowledgeId: row.id,
        reason: `Memory forget tombstone: ${reason}`.slice(0, 300),
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) retracted += 1;
    }
    return retracted;
  },
);

export const isGeneralText = (claimText: string): boolean =>
  /^\p{Ll}[\p{Ll}\p{M}'\u2019-]*(?:\s+\p{Ll}[\p{Ll}\p{M}'\u2019-]*)?$/u.test(
    stripMemoryEnvelope(stripRecallMetaSuffix(claimText)).replace(
      /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,
      "",
    ),
  );

const COPY_TABLES = [
  { table: "nuko_rsi_live_eval_cases", remove: deleteForgottenRecallCases },
  { table: "nuko_memory_recall_stats", remove: deleteForgottenRecallStats },
];

const deleteForgottenCopies = Effect.fn("MemoryControl.deleteForgottenCopies")(function* (
  sql: SqlClient.SqlClient,
  rule: MemoryControlRule,
  claimText: string,
  exactOnly: boolean,
) {
  const claimRule = { ...rule, rawClaim: claimText.trim().slice(0, 1_000) };
  const claimKey = exactClaimKey(claimRule.rawClaim);
  const statesForgotten = (text: string, cutAt: number): boolean => {
    const key = exactClaimKey(text);
    if (exactOnly && key !== claimKey) return false;
    const cutFromClaim = text.length >= cutAt && key !== claimKey && claimKey.includes(key);
    return (
      isClaimSuppressedByControlRules([rule], text) &&
      (isClaimForgotten([claimRule], text) ||
        (cutFromClaim && isClaimForgotten([claimRule], text.replace(/\S+$/u, ""))))
    );
  };
  const cleaned = yield* Effect.forEach(COPY_TABLES, ({ table, remove }) =>
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`.pipe(
      Effect.flatMap((found) =>
        found.length === 0 ? Effect.void : remove(sql, rule.botThreadId, statesForgotten),
      ),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("Copies of a forgotten fact could not be deleted.", {
          botThreadId: rule.botThreadId,
          table,
          cause,
        }).pipe(Effect.as(false)),
      ),
    ),
  );
  return cleaned.every(Boolean);
});

export const mentionsForgottenClaims = Effect.fn("MemoryControl.mentionsForgottenClaims")(
  function* (
    botThreadId: ThreadId,
    recorded: ReadonlyArray<{ readonly rule: MemoryControlRule; readonly claim: string }>,
  ) {
    const sql = attachedSql;
    if (sql === undefined) return false;
    const claimRules = recorded.map(({ rule, claim }) => ({ ...rule, rawClaim: claim }));
    let mentioned = false;
    const look = (text: string) => {
      mentioned ||= isClaimForgotten(claimRules, text);
      return false;
    };
    yield* Effect.forEach(COPY_TABLES, ({ remove }) =>
      remove(sql, botThreadId, look).pipe(Effect.ignoreCause({ log: true })),
    );
    return mentioned;
  },
);

/**
 * Records a persistent `forget` tombstone, cascades retraction to `nuko_rsi_knowledge`, and deletes
 * the copies recall left in this Bot's evaluation cases and recall statistics.
 */
export const recordForgetTombstone = Effect.fn("MemoryControl.recordForgetTombstone")(function* (
  input: {
    readonly botThreadId: ThreadId;
    readonly claim: string;
    readonly scope?: MemoryScope | undefined;
    readonly excludedMessageIds?: ReadonlyArray<string> | undefined;
    readonly reason: string;
    readonly createdBy?: string | undefined;
    readonly ownOnly?: boolean | undefined;
    readonly exactCopiesOnly?: boolean | undefined;
  },
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const rule = yield* addMemoryControlRule(
    {
      botThreadId: input.botThreadId,
      mode: "forget",
      claim: input.claim,
      scope: input.scope,
      excludedMessageIds: input.excludedMessageIds,
      reason: input.reason,
      createdBy: input.createdBy ?? "bot",
    },
    sqlOverride,
  );
  const sql = sqlOverride ?? attachedSql;
  let knowledgeRetracted = 0;
  let copiesDeleted = true;
  if (sql !== undefined) {
    knowledgeRetracted = yield* retractKnowledgeMatchingForgetClaim(
      sql,
      input.botThreadId,
      input.claim,
      rule.scope,
      input.reason,
      input.ownOnly === true,
    ).pipe(Effect.orElseSucceed(() => 0));
    copiesDeleted = yield* deleteForgottenCopies(
      sql,
      rule,
      input.claim,
      input.exactCopiesOnly === true || isGeneralText(input.claim),
    );
  }
  return { rule, knowledgeRetracted, copiesDeleted };
});

/**
 * Explicit re-save restoration: clears matching `forget` tombstones only when a Bot or owner
 * explicitly saves the same claim again. Never called by dreaming, compaction, or background sync.
 */
export const clearForgetTombstonesForClaim = Effect.fn("MemoryControl.clearForgetForClaim")(
  function* (
    botThreadId: ThreadId,
    text: string,
    scope?: MemoryScope | undefined,
    sqlOverride?: SqlClient.SqlClient | undefined,
  ) {
    const normalizedScope =
      normalizeMemoryScope(scope) ?? normalizeMemoryScope(parseScopedMemory(text).scope);
    const active = listActiveControlRules(botThreadId, { modes: ["forget"] });
    const matchingIds: string[] = [];
    for (const rule of active) {
      if (matchesControlRule(rule, text, normalizedScope)) {
        matchingIds.push(rule.id);
        upsertInMemoryRule({ ...rule, active: false });
      }
    }
    const sql = sqlOverride ?? attachedSql;
    if (sql !== undefined && matchingIds.length > 0) {
      yield* sql`
        UPDATE nuko_memory_control_rules
        SET active = 0
        WHERE ${sql.in("id", matchingIds)}
      `.pipe(Effect.ignore);
    }
    if (matchingIds.length > 0) {
      invalidateTurnRecallCache(botThreadId, "both");
    }
    return matchingIds.length;
  },
);

export const clearExpiredControlRules = Effect.fn("MemoryControl.clearExpired")(function* (
  nowMs?: number | undefined,
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const cutoff = nowMs ?? (yield* Clock.currentTimeMillis);
  let cleared = 0;
  for (const [, botRules] of rulesByBot) {
    for (const [id, rule] of botRules) {
      if (rule.expiresAtMs !== null && rule.expiresAtMs <= cutoff) {
        botRules.delete(id);
        cleared += 1;
      }
    }
  }
  const sql = sqlOverride ?? attachedSql;
  if (sql !== undefined) {
    yield* sql`
      UPDATE nuko_memory_control_rules
      SET active = 0
      WHERE active = 1 AND expires_at_ms IS NOT NULL AND expires_at_ms <= ${cutoff}
    `.pipe(Effect.ignore);
  }
  return cleared;
});

/** Synchronously lists active non-expired rules from the in-memory store for `botThreadId`. */
export function listActiveControlRules(
  botThreadId: ThreadId,
  options?: {
    readonly modes?: ReadonlyArray<MemoryControlMode> | undefined;
    readonly nowMs?: number | undefined;
  },
): ReadonlyArray<MemoryControlRule> {
  const map = rulesByBot.get(botThreadId);
  if (map === undefined || map.size === 0) return [];
  const nowMs = options?.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const allowed = options?.modes === undefined ? undefined : new Set(options.modes);
  const out: MemoryControlRule[] = [];
  for (const rule of map.values()) {
    if (!rule.active) continue;
    if (rule.expiresAtMs !== null && rule.expiresAtMs <= nowMs) continue;
    if (allowed !== undefined && !allowed.has(rule.mode)) continue;
    out.push(rule);
  }
  return out;
}

/**
 * Read-only loader safe inside `NodeSqliteClient.readOnly` transactions (such as
 * `HistorySearchService`). Reads `nuko_memory_control_rules` if present and merges any active
 * in-memory rules so both SQLite-backed and in-memory-only unit tests stay consistent.
 */
export const readActiveControlRules = Effect.fn("MemoryControl.readActive")(function* (
  sql: SqlClient.SqlClient | undefined,
  botThreadId: ThreadId,
  options?: {
    readonly modes?: ReadonlyArray<MemoryControlMode> | undefined;
    readonly nowMs?: number | undefined;
  },
) {
  const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
  const allowed = options?.modes === undefined ? undefined : new Set(options.modes);
  const merged = new Map<string, MemoryControlRule>();
  for (const rule of listActiveControlRules(botThreadId, { modes: options?.modes, nowMs })) {
    merged.set(rule.id, rule);
  }
  if (sql !== undefined) {
    const hasTable = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'table' AND name = 'nuko_memory_control_rules'
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));
    if (hasTable) {
      const rows = yield* sql<ControlRuleRow>`
          SELECT * FROM nuko_memory_control_rules
          WHERE bot_thread_id = ${botThreadId}
            AND active = 1
            AND (expires_at_ms IS NULL OR expires_at_ms > ${nowMs})
          ORDER BY created_at_ms DESC
        `;
      for (const row of rows) {
        const parsed = ruleFromRow(row);
        if (parsed === null) continue;
        if (allowed !== undefined && !allowed.has(parsed.mode)) continue;
        merged.set(parsed.id, parsed);
      }
    }
  }
  return [...merged.values()];
});

export const loadActiveControlRulesReadOnly = (
  ...args: Parameters<typeof readActiveControlRules>
) =>
  readActiveControlRules(...args).pipe(
    Effect.orElseSucceed(() => listActiveControlRules(args[1], args[2])),
  );

/**
 * Deterministically tests whether `candidateText` (and/or `candidateMessageId`) matches a control
 * rule (`forget`, `withhold`, or `incognito`). Respects scope boundaries when both rule and
 * candidate carry a structured scope.
 */
function matchesControlRule(
  rule: MemoryControlRule,
  candidateText: string,
  candidateScope?: MemoryScope | undefined,
  candidateMessageId?: string | undefined,
  nowMs?: number | undefined,
  claimOnly = false,
): boolean {
  if (!rule.active) return false;
  if (rule.expiresAtMs !== null && nowMs !== undefined && rule.expiresAtMs <= nowMs) {
    return false;
  }
  if (
    candidateMessageId !== undefined &&
    rule.excludedMessageIds.length > 0 &&
    rule.excludedMessageIds.includes(candidateMessageId)
  ) {
    return true;
  }
  const resolvedCandidateScope = normalizeMemoryScope(candidateScope) ?? scopeOf(candidateText);
  if (
    rule.scope !== undefined &&
    resolvedCandidateScope !== undefined &&
    !scopesEqualForRetire(rule.scope, resolvedCandidateScope)
  ) {
    return false;
  }
  if (rule.normalizedClaim === "" && rule.topicTokens.length === 0) {
    return false;
  }
  if (claimOnly) return statesClaim(rule, candidateText);
  const candidateBody = stripMemoryEnvelope(stripRecallMetaSuffix(candidateText));
  const normalizedCandidate = normalizeClaimText(candidateText);
  if (normalizedCandidate === "") return false;

  if (rule.normalizedClaim !== "") {
    if (normalizedCandidate === rule.normalizedClaim) return true;
    if (nearDuplicate(rule.rawClaim || rule.normalizedClaim, candidateBody)) return true;
    if (
      rule.normalizedClaim.length >= 10 &&
      (normalizedCandidate.includes(rule.normalizedClaim) ||
        (normalizedCandidate.length >= 10 && rule.normalizedClaim.includes(normalizedCandidate)))
    ) {
      return true;
    }
  }

  // Topic overlap is not the same claim when the values differ: forgetting "retry limit is 500"
  // must not hide the current "retry limit is 600". Withhold rules cover a whole topic.
  if (rule.mode !== "withhold" && rule.rawClaim !== "") {
    const ruleValues = claimValues(stripMemoryEnvelope(rule.rawClaim));
    const candidateValues = claimValues(candidateBody);
    if (ruleValues !== "" && candidateValues !== "" && ruleValues !== candidateValues) return false;
  }

  if (rule.topicTokens.length >= 2) {
    const candidateTokens = new Set(extractControlTopicTokens(candidateText));
    let matchedCount = 0;
    for (const token of rule.topicTokens) {
      if (candidateTokens.has(token) || normalizedCandidate.includes(token)) {
        matchedCount += 1;
      }
    }
    if (rule.mode === "withhold" && matchedCount === rule.topicTokens.length) {
      return true;
    }
    const threshold = rule.topicTokens.length === 2 ? 2 : Math.ceil(rule.topicTokens.length * 0.75);
    if (matchedCount >= threshold) return true;
  } else if (rule.mode === "withhold" && rule.topicTokens.length === 1) {
    const single = rule.topicTokens[0]!;
    if (single.length >= 5) {
      const candidateTokens = new Set(extractControlTopicTokens(candidateText));
      if (candidateTokens.has(single)) return true;
    }
  }

  return false;
}

export function isClaimSuppressedByControlRules(
  rules: ReadonlyArray<MemoryControlRule>,
  candidateText: string,
  candidateScope?: MemoryScope | undefined,
  nowMs?: number | undefined,
): boolean {
  for (const rule of rules) {
    if (rule.mode !== "forget" && rule.mode !== "withhold") continue;
    if (matchesControlRule(rule, candidateText, candidateScope, undefined, nowMs)) {
      return true;
    }
  }
  return false;
}

export const isClaimHiddenFromRecall = (
  rules: ReadonlyArray<MemoryControlRule>,
  text: string,
  scope: MemoryScope | undefined,
  nowMs: number,
): boolean =>
  rules.some((rule) =>
    isClaimSuppressedByControlRules(
      [rule],
      text,
      scope !== undefined && sourceScopeCoveredByTarget(scope, rule.scope) ? rule.scope : scope,
      nowMs,
    ),
  );

// Whole tokens with operators kept, so "3000" is not "30001" and "< 500 ms" is not "> 500 ms".
// List markers go only at the start of a line. Paired bold marks are formatting; inline code
// keeps its text as written (so a glob's "**" stays) and loses only its backticks.
const claimTokens = (text: string): ReadonlyArray<string> => {
  const code: Array<string> = [];
  const prose = text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, ""))
    .join(" ")
    .replace(/`([^`]*)`/gu, (_span, inner: string) => `\u0000${code.push(inner) - 1}\u0000`)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/gu, "$1")
    .replace(/`/gu, "")
    .replace(/\u0000(\d+)\u0000/gu, (_slot, index: string) => code[Number(index)] ?? "");
  return exactClaimKey(prose)
    .split(" ")
    .map((token) => token.replace(/^[("'“”‘’[]+|[.,;:!?)"'“”‘’\]]+$/gu, ""))
    .filter((token) => token !== "");
};

const containsRun = (tokens: ReadonlyArray<string>, run: ReadonlyArray<string>): boolean => {
  for (let start = 0; start + run.length <= tokens.length; start += 1) {
    if (run.every((token, offset) => tokens[start + offset] === token)) return true;
  }
  return false;
};

const symbolTokens = (tokens: ReadonlyArray<string>): string =>
  tokens
    .filter((token) => !/[\p{L}\p{N}]/u.test(token))
    .toSorted()
    .join(" ");

const readOnce = <A>(read: (text: string) => A) => {
  let last: { readonly text: string; readonly value: A } | undefined;
  return (text: string): A => {
    if (last?.text !== text) last = { text, value: read(text) };
    return last.value;
  };
};
const tokensOf = readOnce(claimTokens);
const symbolsOf = readOnce((text) => symbolTokens(tokensOf(text)));
const factsOf = readOnce((text) => factWords(stripMemoryEnvelope(stripRecallMetaSuffix(text))));
const scopeOf = readOnce((text) => normalizeMemoryScope(parseScopedMemory(text).scope));

const readClaims = new WeakMap<
  MemoryControlRule,
  {
    readonly tokens: ReadonlyArray<string>;
    readonly symbols: string;
    readonly facts: ReadonlyArray<string>;
  }
>();
const claimOf = (rule: MemoryControlRule) => {
  const known = readClaims.get(rule);
  if (known !== undefined) return known;
  const text = rule.rawClaim || rule.normalizedClaim;
  const tokens = claimTokens(text);
  const claim = { tokens, symbols: symbolTokens(tokens), facts: factWords(text) };
  readClaims.set(rule, claim);
  return claim;
};

function statesClaim(rule: MemoryControlRule, candidateText: string): boolean {
  const { tokens: claim, symbols, facts } = claimOf(rule);
  const candidate = tokensOf(candidateText);
  if (claim.length === 0 || candidate.length === 0) return false;
  if (containsRun(candidate, claim) || (candidate.length >= 4 && containsRun(claim, candidate))) {
    return true;
  }
  return symbols === symbolsOf(candidateText) && sameFact(facts, factsOf(candidateText));
}

/**
 * Splits note or instructions text into the units a claim is written in: a paragraph or a list
 * item, with its wrapped lines. Each unit's lines are returned so a caller can drop the unit.
 */
export function claimBlocks(text: string): ReadonlyArray<ReadonlyArray<string>> {
  const blocks: Array<Array<string>> = [];
  let current: Array<string> | undefined;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const starts = trimmed === "" || /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\|)/u.test(trimmed);
    if (current === undefined || starts) {
      current = [];
      blocks.push(current);
    }
    current.push(line);
  }
  return blocks;
}

/**
 * Whether `candidateText` states a forgotten claim itself, not just shares its topic: forgetting
 * "port 3000" must not block a line saying "port 4000". For checks on new writes.
 */
export function isClaimForgotten(
  rules: ReadonlyArray<MemoryControlRule>,
  candidateText: string,
): boolean {
  return rules.some(
    (rule) =>
      rule.mode === "forget" &&
      matchesControlRule(rule, candidateText, undefined, undefined, undefined, true),
  );
}

export function isMessageSuppressedByControlRules(
  rules: ReadonlyArray<MemoryControlRule>,
  messageId: string | undefined,
  candidateText: string,
  candidateScope?: MemoryScope | undefined,
  nowMs?: number | undefined,
): boolean {
  for (const rule of rules) {
    if (rule.mode !== "forget" && rule.mode !== "withhold" && rule.mode !== "incognito") continue;
    if (
      rule.mode === "incognito" &&
      rule.excludedMessageIds.length === 0 &&
      rule.normalizedClaim === "" &&
      rule.topicTokens.length === 0
    ) {
      // Session-wide incognito does not erase prior history unless messageIds/topics were specified.
      continue;
    }
    if (matchesControlRule(rule, candidateText, candidateScope, messageId, nowMs)) {
      return true;
    }
  }
  return false;
}

/**
 * True when the turn is running in incognito mode (either via an explicit inline directive in the
 * message or an active `incognito` control rule for this Bot).
 */
export function isIncognitoActiveForTurn(
  botThreadId: ThreadId,
  messageText: string,
  nowMs?: number | undefined,
  rulesOverride?: ReadonlyArray<MemoryControlRule> | undefined,
): boolean {
  if (detectIncognitoDirective(messageText)) return true;
  const rules =
    rulesOverride ?? listActiveControlRules(botThreadId, { modes: ["incognito"], nowMs });
  for (const rule of rules) {
    if (!rule.active || rule.mode !== "incognito") continue;
    if (rule.expiresAtMs !== null && nowMs !== undefined && rule.expiresAtMs <= nowMs) continue;
    // Empty claim/topicTokens means whole-session incognito; otherwise topic-scoped incognito.
    if (rule.normalizedClaim === "" && rule.topicTokens.length === 0) return true;
    if (matchesControlRule(rule, messageText, undefined, undefined, nowMs)) return true;
  }
  return false;
}

/** Compact forget-tombstone suppression cues appended to `/compact` instructions. */
export function formatForgetTombstonesForCompaction(
  rules: ReadonlyArray<MemoryControlRule>,
  maxChars = 280,
): string | null {
  const forgetRules = rules.filter((rule) => rule.active && rule.mode === "forget");
  if (forgetRules.length === 0) return null;
  const labels: string[] = [];
  let used = 0;
  for (const rule of forgetRules.slice(0, 8)) {
    const label = (rule.rawClaim || rule.normalizedClaim).replace(/\s+/gu, " ").trim().slice(0, 80);
    if (label === "") continue;
    const piece = `"${label}"`;
    if (used + piece.length + 2 > maxChars && labels.length > 0) break;
    labels.push(piece);
    used += piece.length + 2;
  }
  if (labels.length === 0) return null;
  return `- Forgotten memory tombstones (NEVER include or resurrect in summary): ${labels.join(", ")}.`;
}
