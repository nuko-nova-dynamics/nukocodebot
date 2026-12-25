// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic control-rule identifiers.
import * as NodeCrypto from "node:crypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { retractKnowledge } from "../rsi/knowledge.ts";
import { deleteForgottenRecallCases, encodeRsiJson } from "../rsi/store.ts";
import { invalidateTurnRecallCache } from "./engines.ts";
import { factWords, sameFact, stripRecallMetaSuffix } from "./hygiene.ts";
import { botDecidesOffTheRecord } from "./offTheRecord/switch.ts";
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
  readonly scope_json: string | null;
  readonly excluded_message_ids_json: string;
  readonly expires_at_ms: number | null;
  readonly created_at_ms: number;
  readonly created_by: string;
  readonly reason: string;
  readonly active: number;
}

const INCOGNITO_DIRECTIVE_RE =
  /\b(?:off\s+the\s+record|incognito(?:\s+mode)?|(?:do\s+not|don['\u2019]t)\s+(?:remember|save|store|record|log)\s+(?:this|that|anything(?:\s+(?:here|from\s+this\s+(?:chat|conversation|turn|session|thread)))?)|no\s+(?:guardes|recuerdes)\s+(?:esto|nada)|sin\s+guardar\s+en\s+memoria)\b/iu;

/** How long an inline "off the record" keeps the Bot incognito. */
export const INCOGNITO_SESSION_MS = 60 * 60_000;

const CLAIM_LIMIT = 1_000;
const rulesByBot = new Map<string, Map<string, MemoryControlRule>>();
const offTheRecordIds = new Set<string>();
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
  if (rule.active && rule.mode === "withhold" && rule.expiresAtMs === null)
    for (const id of rule.excludedMessageIds) offTheRecordIds.add(id);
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
  offTheRecordIds.clear();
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
  offTheRecordIds.clear();
  attachedSql = undefined;
}

export const incognitoDirectiveWords = (messageText: string): string | undefined =>
  botDecidesOffTheRecord()
    ? undefined
    : INCOGNITO_DIRECTIVE_RE.exec(messageText)?.[0].replace(/\s+/gu, " ");

export const asksInWordsWhereNoBotDecides = (messageText: string): boolean =>
  INCOGNITO_DIRECTIVE_RE.test(messageText);

/** Detects explicit inline incognito directives (English & Spanish) in an owner message. */
export function detectIncognitoDirective(messageText: string): boolean {
  return incognitoDirectiveWords(messageText) !== undefined;
}

const makeControlRuleId = (
  botThreadId: ThreadId,
  mode: MemoryControlMode,
  claimKey: string,
  scope: MemoryScope | undefined,
  createdAtMs: number,
): string => {
  const hash = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        botThreadId,
        mode,
        claimKey,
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
  const rawClaim = (input.claim ?? "").trim().slice(0, CLAIM_LIMIT);
  const parsedScope =
    normalizeMemoryScope(input.scope) ??
    (rawClaim !== "" ? normalizeMemoryScope(parseScopedMemory(rawClaim).scope) : undefined);
  const normalizedClaim = rawClaim === "" ? "" : normalizeClaimText(rawClaim);
  const claimKey = exactClaimKey(rawClaim);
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
        exactClaimKey(existing.rawClaim) === claimKey &&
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
    id: makeControlRuleId(
      input.botThreadId,
      input.mode,
      claimKey === "" ? excludedMessageIds.join(" ") : claimKey,
      parsedScope,
      nowMs,
    ),
    botThreadId: input.botThreadId,
    mode: input.mode,
    rawClaim,
    normalizedClaim,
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
        id, bot_thread_id, mode, raw_claim, normalized_claim,
        scope_json, excluded_message_ids_json, expires_at_ms, created_at_ms,
        created_by, reason, active
      ) VALUES (
        ${rule.id},
        ${rule.botThreadId},
        ${rule.mode},
        ${rule.rawClaim},
        ${rule.normalizedClaim},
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
  exactOnly: boolean,
) {
  const claimKey = exactClaimKey(rule.rawClaim);
  const statesForgotten = (text: string, cutAt: number): boolean => {
    const key = exactClaimKey(text);
    if (exactOnly && key !== claimKey) return false;
    const cutFromClaim =
      text.length >= cutAt &&
      key !== claimKey &&
      claimKey.includes(text.endsWith(".") ? `${key}.` : key);
    return (
      isClaimSuppressedByControlRules([rule], text) ||
      (cutFromClaim && isClaimForgotten([rule], text.replace(/\S+$/u, "")))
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

const hasRulesTable = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'nuko_memory_control_rules'
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

export const OFF_THE_RECORD = "Off the record";

export const isOffTheRecord = (messageId: string): boolean => offTheRecordIds.has(messageId);

export const hourOffTheRecordCovers = (threadId: ThreadId, sentAtMs: number): boolean =>
  [...(rulesByBot.get(threadId)?.values() ?? [])].some(
    ({ mode, normalizedClaim, createdAtMs, expiresAtMs }) =>
      mode === "incognito" &&
      normalizedClaim === "" &&
      createdAtMs <= sentAtMs &&
      (expiresAtMs === null || sentAtMs < expiresAtMs),
  );

export const keepOffTheRecord = Effect.fn("MemoryControl.keepOffTheRecord")(function* (
  message: { readonly threadId: ThreadId; readonly id: string; readonly sentAtMs: number },
  sql?: SqlClient.SqlClient | undefined,
) {
  offTheRecordIds.add(message.id);
  yield* addMemoryControlRule(
    {
      botThreadId: message.threadId,
      mode: "withhold",
      excludedMessageIds: [message.id],
      createdBy: "owner",
      reason: OFF_THE_RECORD,
      createdAtMs: message.sentAtMs,
    },
    sql,
  );
});

export const readEveryActiveControlRule = Effect.fn("MemoryControl.readEveryActive")(function* (
  sql: SqlClient.SqlClient,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  const inMemory = [...rulesByBot.keys()].flatMap((id) =>
    listActiveControlRules(ThreadId.make(id), { nowMs }),
  );
  if (sql === attachedSql) return inMemory;
  const stored = (yield* hasRulesTable(sql))
    ? yield* sql<ControlRuleRow>`
        SELECT * FROM nuko_memory_control_rules
        WHERE active = 1 AND (expires_at_ms IS NULL OR expires_at_ms > ${nowMs})
      `
    : [];
  const rules = [...inMemory, ...stored.flatMap((row) => ruleFromRow(row) ?? [])];
  return [...new Map(rules.map((rule) => [rule.id, rule])).values()];
});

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
  const memoryHoldsEveryRule = sql === attachedSql;
  if (sql !== undefined && !memoryHoldsEveryRule) {
    if (yield* hasRulesTable(sql)) {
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
}, NodeSqliteClient.readOnly);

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
type ClaimMatch = "stated" | "mentioned" | "partly";

function matchesControlRule(
  rule: MemoryControlRule,
  candidateText: string,
  candidateScope?: MemoryScope | undefined,
  candidateMessageId?: string | undefined,
  nowMs?: number | undefined,
  match: ClaimMatch = "stated",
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
  if (rule.normalizedClaim === "") return false;
  return match === "partly"
    ? partlyStatesClaim(rule, candidateText)
    : statesClaim(rule, candidateText, match);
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
const BLOCK_END = "\u0001";
const claimWords = (text: string) => {
  const code: Array<string> = [];
  const prose = claimBlocks(text)
    .map((lines) => lines.map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "")).join(" "))
    .join(` ${BLOCK_END} `)
    .replace(/`([^`]*)`/gu, (_span, inner: string) => `\u0000${code.push(inner) - 1}\u0000`)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/gu, "$1")
    .replace(/`/gu, "")
    .replace(/\u0000(\d+)\u0000/gu, (_slot, index: string) => code[Number(index)] ?? "");
  const tokens: Array<string> = [];
  const sentenceEnds = new Set<number>();
  const introEnds = new Set<number>();
  for (const word of exactClaimKey(prose).split(" ")) {
    if (word === BLOCK_END) sentenceEnds.add(tokens.length - 1);
    const token = word.replace(/^[("'“”‘’[]+|[.,;:!?)"'“”‘’\]]+$/gu, "");
    if (token === "" || token === BLOCK_END) continue;
    tokens.push(token);
    if (/[.;!?]["'“”‘’)\]]*$/u.test(word)) sentenceEnds.add(tokens.length - 1);
    if (/[,:]$/u.test(word)) introEnds.add(tokens.length - 1);
  }
  sentenceEnds.add(tokens.length - 1);
  return { tokens, sentenceEnds, introEnds };
};

const containsRun = (tokens: ReadonlyArray<string>, run: ReadonlyArray<string>): boolean => {
  for (let start = 0; start + run.length <= tokens.length; start += 1) {
    if (run.every((token, offset) => tokens[start + offset] === token)) return true;
  }
  return false;
};

const hasSentence = (
  { tokens, sentenceEnds, introEnds }: ReturnType<typeof claimWords>,
  sentence: ReadonlyArray<string>,
): boolean =>
  [...sentenceEnds].some((end) => {
    const start = end - sentence.length + 1;
    const isOpening = start === 0 || sentenceEnds.has(start - 1) || introEnds.has(start - 1);
    return isOpening && sentence.every((token, offset) => tokens[start + offset] === token);
  });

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
const wordsOf = readOnce(claimWords);
const tokensOf = (text: string) => wordsOf(text).tokens;
const symbolsOf = readOnce((text) => symbolTokens(tokensOf(text)));
const factsOf = readOnce((text) => factWords(stripMemoryEnvelope(stripRecallMetaSuffix(text))));
const scopeOf = readOnce((text) => normalizeMemoryScope(parseScopedMemory(text).scope));

const readClaims = new WeakMap<
  MemoryControlRule,
  {
    readonly tokens: ReadonlyArray<string>;
    readonly symbols: string;
    readonly facts: ReadonlyArray<string>;
    readonly isSentence: boolean;
  }
>();
const claimOf = (rule: MemoryControlRule) => {
  const known = readClaims.get(rule);
  if (known !== undefined) return known;
  const kept = rule.rawClaim || rule.normalizedClaim;
  const mayEndInsideAWord = kept.length >= CLAIM_LIMIT;
  const text = mayEndInsideAWord ? kept.replace(/\s\S*$/u, "") : kept;
  const { tokens } = claimWords(text);
  const isSentence =
    !mayEndInsideAWord &&
    tokens.length >= 2 &&
    /[.!?]$/u.test(stripMemoryEnvelope(stripRecallMetaSuffix(text)));
  const claim = { tokens, symbols: symbolTokens(tokens), facts: factsOf(text), isSentence };
  readClaims.set(rule, claim);
  return claim;
};

/**
 * A forgotten sentence is stated by a line that has it as a whole sentence: "the server is Osprey
 * (was Falcon)" and "the server is Falcon West" are other facts, "For Gmail, use Falcon" is not.
 * A name or topic counts anywhere.
 */
function statesClaim(rule: MemoryControlRule, candidateText: string, match: ClaimMatch): boolean {
  const { tokens: claim, symbols, facts, isSentence } = claimOf(rule);
  const candidate = tokensOf(candidateText);
  if (claim.length === 0) return false;
  const wholeSentence = isSentence && match === "stated";
  if (wholeSentence && hasSentence(wordsOf(candidateText), claim)) return true;
  // A forgotten word such as "alarm" is too short to hide every line that has it.
  const longEnough =
    claim.length >= 2 || rule.normalizedClaim.length >= 10 || candidate.length === 1;
  if (!wholeSentence && longEnough && containsRun(candidate, claim)) return true;
  return (
    facts.length > 0 &&
    symbols === symbolsOf(candidateText) &&
    facts.join(" ") === factsOf(candidateText).join(" ")
  );
}

function partlyStatesClaim(rule: MemoryControlRule, candidateText: string): boolean {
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
      matchesControlRule(rule, candidateText, undefined, undefined, undefined, "partly"),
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
      rule.normalizedClaim === ""
    ) {
      // Session-wide incognito does not erase prior history unless messageIds/topics were specified.
      continue;
    }
    if (matchesControlRule(rule, candidateText, candidateScope, messageId, nowMs, "mentioned")) {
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
    const wholeSession = rule.normalizedClaim === "";
    if (wholeSession) return true;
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
