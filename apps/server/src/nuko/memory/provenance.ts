// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for claim-hash indexing in provenance ledger.
import * as NodeCrypto from "node:crypto";

import { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { encodeRsiJson } from "../rsi/store.ts";
import { stripRecallMetaSuffix } from "./hygiene.ts";
import { stripMemoryEnvelope } from "./scope.ts";

/**
 * Write-time provenance, external-turn tainting, and recall-loop block stripping.
 * Prevents untrusted external sources or recalled memory blocks from self-promoting.
 */
export type MemoryOriginClass = "owner" | "bot_derived" | "external_untrusted" | "system_routine";
export type MemorySessionKind = "interactive" | "routine" | "dream" | "subagent";

export interface MemoryProvenanceRecord {
  readonly id: string;
  readonly botThreadId: ThreadId;
  readonly memory: "own" | "shared";
  readonly saveId?: string | undefined;
  readonly documentId?: string | undefined;
  readonly episodeId?: string | undefined;
  readonly claimHash: string;
  readonly originClass: MemoryOriginClass;
  readonly sessionKind: MemorySessionKind;
  readonly taintedByExternal: boolean;
  readonly sourceRunId?: string | undefined;
  readonly taintSources: ReadonlyArray<string>;
  readonly createdAtMs: number;
}

interface ProvenanceRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly memory: string;
  readonly save_id: string | null;
  readonly document_id: string | null;
  readonly episode_id: string | null;
  readonly claim_hash: string;
  readonly origin_class: string;
  readonly session_kind: string;
  readonly tainted_by_external: number;
  readonly source_run_id: string | null;
  readonly taint_sources_json: string;
  readonly created_at_ms: number;
}

const MAX_TAINTED_TURNS = 512;
const MAX_IN_MEMORY_PROVENANCE = 4_000;

interface TurnTaintEntry {
  readonly sources: Set<string>;
  readonly taintedAtMs: number;
}

const taintedTurns = new Map<string, TurnTaintEntry>();
const provenanceByClaimHash = new Map<string, MemoryProvenanceRecord>();
const provenanceBySaveId = new Map<string, MemoryProvenanceRecord>();
let attachedSql: SqlClient.SqlClient | undefined;

const taintKey = (threadId: ThreadId, runId?: string | null | undefined): string =>
  `${threadId}\0${runId ?? "__active__"}`;

function computeProvenanceClaimHash(text: string): string {
  const normalized = stripMemoryEnvelope(stripRecallMetaSuffix(text))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
  return NodeCrypto.createHash("sha256").update(normalized).digest("hex");
}

const EXTERNAL_UNTRUSTED_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> =
  [
    {
      label: "external_email",
      re: /\b(?:inbound\s+email|email\s+from|from:\s*[^\n]+@[^\n]+|subject:\s*[^\n]+)\b/iu,
    },
    {
      label: "external_web",
      re: /\b(?:web\s+page\s+content|fetched\s+from\s+https?:\/\/|browser\s+snapshot|untrusted\s+web\s+content)\b/iu,
    },
    {
      label: "external_pr_comment",
      re: /\b(?:github\s+(?:issue|pr|pull\s+request)\s+comment\s+from|external\s+reviewer\s+comment|third[- ]party\s+comment)\b/iu,
    },
    {
      label: "external_untrusted_envelope",
      re: /\[(?:untrusted\s+external\s+content|external\s+message|guest\s+message)[^\]]*\]/iu,
    },
  ];

/** Detects whether text carries external untrusted content markers that must taint the turn. */
export function detectExternalUntrustedSources(text: string): ReadonlyArray<string> {
  if (text.trim() === "") return [];
  const found: string[] = [];
  for (const { label, re } of EXTERNAL_UNTRUSTED_PATTERNS) {
    if (re.test(text)) found.push(label);
  }
  return found;
}

/** Marks a Bot turn/run as tainted by external untrusted content. */
export function markTurnTaintedByExternal(
  threadId: ThreadId,
  sourceLabel: string,
  runId?: string | null | undefined,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): void {
  const key = taintKey(threadId, runId);
  let entry = taintedTurns.get(key);
  if (entry === undefined) {
    entry = { sources: new Set<string>(), taintedAtMs: nowMs };
    taintedTurns.set(key, entry);
    while (taintedTurns.size > MAX_TAINTED_TURNS) {
      const oldest = taintedTurns.keys().next().value;
      if (oldest === undefined) break;
      taintedTurns.delete(oldest);
    }
  }
  entry.sources.add(sourceLabel.trim().slice(0, 80) || "external_untrusted");
}

export function isTurnTaintedByExternal(
  threadId: ThreadId,
  runId?: string | null | undefined,
): boolean {
  if (runId != null && taintedTurns.has(taintKey(threadId, runId))) return true;
  return taintedTurns.has(taintKey(threadId, null));
}

function getTurnTaintSources(
  threadId: ThreadId,
  runId?: string | null | undefined,
): ReadonlyArray<string> {
  const sources = new Set<string>();
  const specific = runId != null ? taintedTurns.get(taintKey(threadId, runId)) : undefined;
  const active = taintedTurns.get(taintKey(threadId, null));
  if (specific !== undefined) {
    for (const s of specific.sources) sources.add(s);
  }
  if (active !== undefined) {
    for (const s of active.sources) sources.add(s);
  }
  return [...sources];
}

export function clearTurnTaint(threadId: ThreadId, runId?: string | null | undefined): void {
  if (runId !== undefined) {
    taintedTurns.delete(taintKey(threadId, runId));
    return;
  }
  const prefix = `${threadId}\0`;
  for (const key of taintedTurns.keys()) {
    if (key.startsWith(prefix)) taintedTurns.delete(key);
  }
}

/**
 * Structural promotion precondition (SSGM + OpenClaw):
 * Untrusted external inputs, tainted turns, routine runs, and subagents are structurally
 * ineligible for automatic promotion into `preferences.md`, attested rules, or shared defaults.
 */
export function isPromotionEligibleOrigin(provenance: {
  readonly originClass: MemoryOriginClass;
  readonly sessionKind?: MemorySessionKind | undefined;
  readonly taintedByExternal?: boolean | undefined;
}): boolean {
  if (provenance.taintedByExternal === true) return false;
  if (provenance.originClass === "external_untrusted") return false;
  if (provenance.originClass === "system_routine") return false;
  if (provenance.sessionKind === "routine" || provenance.sessionKind === "subagent") {
    return false;
  }
  return true;
}

/**
 * Resolves effective write provenance given explicit caller hints and live turn taint state.
 * A tainted turn unconditionally downgrades `originClass` to `"external_untrusted"`.
 */
export function resolveWriteProvenance(input: {
  readonly botThreadId: ThreadId;
  readonly runId?: string | null | undefined;
  readonly explicitOriginClass?: MemoryOriginClass | undefined;
  readonly sessionKind?: MemorySessionKind | undefined;
  readonly text?: string | undefined;
}): {
  readonly originClass: MemoryOriginClass;
  readonly sessionKind: MemorySessionKind;
  readonly taintedByExternal: boolean;
  readonly taintSources: ReadonlyArray<string>;
} {
  const sessionKind: MemorySessionKind = input.sessionKind ?? "interactive";
  const turnTaintSources = getTurnTaintSources(input.botThreadId, input.runId);
  const inlineUntrusted =
    input.text !== undefined ? detectExternalUntrustedSources(input.text) : [];
  const taintSources = [...new Set([...turnTaintSources, ...inlineUntrusted])];
  const taintedByExternal =
    taintSources.length > 0 || input.explicitOriginClass === "external_untrusted";

  if (taintedByExternal) {
    return {
      originClass: "external_untrusted",
      sessionKind,
      taintedByExternal: true,
      taintSources: taintSources.length > 0 ? taintSources : ["external_untrusted"],
    };
  }
  if (sessionKind === "routine") {
    return {
      originClass: input.explicitOriginClass ?? "system_routine",
      sessionKind,
      taintedByExternal: false,
      taintSources: [],
    };
  }
  return {
    originClass: input.explicitOriginClass ?? "bot_derived",
    sessionKind,
    taintedByExternal: false,
    taintSources: [],
  };
}

// Recall-loop prevention: structurally strip injected memory/intent/anchor envelopes before
// background `observe()` or `threadStateSync.ts` extract state changes.
const INJECTED_MEMORY_BLOCK_PATTERNS: ReadonlyArray<RegExp> = [
  /\n*\[Bot memory\.[^\]]*\][\s\S]*?\[End of bot memory\]\n*/gu,
  /\n*\[Standing intents triggered[^\]]*\][\s\S]*?\[End of standing intents\]\n*/gu,
  /\n*\[Active State Anchor[^\]]*\][\s\S]*?\[End of active state anchor\]\n*/gu,
  /\n*\[Triggered directives[^\]]*\][\s\S]*?\[End of triggered directives\]\n*/gu,
  /\n*\[Active memory recall[^\]]*\][\s\S]*?\[End of active memory recall\]\n*/gu,
  /\n*\[Bot memory is unavailable for this turn\.\]\n*/gu,
];

/**
 * Strips all server-injected memory/intent/anchor blocks from text so recalled facts can never
 * be re-extracted into memory engines or background thread sync (zero recall-loop feedback).
 */
export function stripInjectedMemoryBlocks(text: string): string {
  let cleaned = text;
  for (const pattern of INJECTED_MEMORY_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(pattern, "\n");
  }
  return cleaned.replace(/\n{3,}/gu, "\n\n").trim();
}

const cacheProvenance = (record: MemoryProvenanceRecord): void => {
  const claimKey = `${record.botThreadId}\0${record.memory}\0${record.claimHash}`;
  provenanceByClaimHash.delete(claimKey);
  provenanceByClaimHash.set(claimKey, record);
  while (provenanceByClaimHash.size > MAX_IN_MEMORY_PROVENANCE) {
    const oldest = provenanceByClaimHash.keys().next().value;
    if (oldest === undefined) break;
    provenanceByClaimHash.delete(oldest);
  }
  if (record.saveId !== undefined) {
    provenanceBySaveId.delete(record.saveId);
    provenanceBySaveId.set(record.saveId, record);
    while (provenanceBySaveId.size > MAX_IN_MEMORY_PROVENANCE) {
      const oldest = provenanceBySaveId.keys().next().value;
      if (oldest === undefined) break;
      provenanceBySaveId.delete(oldest);
    }
  }
};

const parseStringArray = (raw: string | null): ReadonlyArray<string> => {
  if (raw === null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
};

const recordFromRow = (row: ProvenanceRow): MemoryProvenanceRecord => ({
  id: row.id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  memory: row.memory === "shared" ? "shared" : "own",
  ...(row.save_id === null ? {} : { saveId: row.save_id }),
  ...(row.document_id === null ? {} : { documentId: row.document_id }),
  ...(row.episode_id === null ? {} : { episodeId: row.episode_id }),
  claimHash: row.claim_hash,
  originClass:
    row.origin_class === "owner" ||
    row.origin_class === "bot_derived" ||
    row.origin_class === "external_untrusted" ||
    row.origin_class === "system_routine"
      ? row.origin_class
      : "bot_derived",
  sessionKind:
    row.session_kind === "interactive" ||
    row.session_kind === "routine" ||
    row.session_kind === "dream" ||
    row.session_kind === "subagent"
      ? row.session_kind
      : "interactive",
  taintedByExternal: row.tainted_by_external === 1,
  ...(row.source_run_id === null ? {} : { sourceRunId: row.source_run_id }),
  taintSources: parseStringArray(row.taint_sources_json),
  createdAtMs: Number(row.created_at_ms),
});

const ensureMemoryProvenanceTable = Effect.fn("MemoryProvenance.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_provenance (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      memory TEXT NOT NULL,
      save_id TEXT,
      document_id TEXT,
      episode_id TEXT,
      claim_hash TEXT NOT NULL,
      origin_class TEXT NOT NULL,
      session_kind TEXT NOT NULL,
      tainted_by_external INTEGER NOT NULL DEFAULT 0,
      source_run_id TEXT,
      taint_sources_json TEXT NOT NULL DEFAULT '[]',
      created_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_provenance_bot_claim
    ON nuko_memory_provenance (bot_thread_id, memory, claim_hash)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_provenance_save
    ON nuko_memory_provenance (save_id)
  `;
});

export const attachMemoryProvenanceStore = Effect.fn("MemoryProvenance.attachStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* ensureMemoryProvenanceTable(sql);
  attachedSql = sql;
  const rows = yield* sql<ProvenanceRow>`
    SELECT * FROM nuko_memory_provenance
    ORDER BY created_at_ms DESC
    LIMIT ${MAX_IN_MEMORY_PROVENANCE}
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProvenanceRow>));
  provenanceByClaimHash.clear();
  provenanceBySaveId.clear();
  for (const row of [...rows].reverse()) {
    cacheProvenance(recordFromRow(row));
  }
});

export const recordMemoryProvenance = Effect.fn("MemoryProvenance.record")(function* (
  input: {
    readonly botThreadId: ThreadId;
    readonly memory: "own" | "shared";
    readonly text: string;
    readonly saveId?: string | undefined;
    readonly documentId?: string | undefined;
    readonly episodeId?: string | undefined;
    readonly originClass?: MemoryOriginClass | undefined;
    readonly sessionKind?: MemorySessionKind | undefined;
    readonly sourceRunId?: string | null | undefined;
    readonly createdAtMs?: number | undefined;
  },
  sqlOverride?: SqlClient.SqlClient | undefined,
) {
  const nowMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);
  const resolved = resolveWriteProvenance({
    botThreadId: input.botThreadId,
    runId: input.sourceRunId,
    explicitOriginClass: input.originClass,
    sessionKind: input.sessionKind,
    text: input.text,
  });
  const claimHash = computeProvenanceClaimHash(input.text);
  const idHash = NodeCrypto.createHash("sha256")
    .update(`${input.botThreadId}\0${input.memory}\0${input.saveId ?? ""}\0${claimHash}\0${nowMs}`)
    .digest("hex")
    .slice(0, 20);
  const record: MemoryProvenanceRecord = {
    id: `mprov-${idHash}`,
    botThreadId: input.botThreadId,
    memory: input.memory,
    ...(input.saveId === undefined ? {} : { saveId: input.saveId }),
    ...(input.documentId === undefined ? {} : { documentId: input.documentId }),
    ...(input.episodeId === undefined ? {} : { episodeId: input.episodeId }),
    claimHash,
    originClass: resolved.originClass,
    sessionKind: resolved.sessionKind,
    taintedByExternal: resolved.taintedByExternal,
    ...(input.sourceRunId == null ? {} : { sourceRunId: input.sourceRunId }),
    taintSources: resolved.taintSources,
    createdAtMs: nowMs,
  };
  cacheProvenance(record);

  const sql = sqlOverride ?? attachedSql;
  if (sql !== undefined) {
    yield* ensureMemoryProvenanceTable(sql);
    yield* sql`
      INSERT INTO nuko_memory_provenance (
        id, bot_thread_id, memory, save_id, document_id, episode_id, claim_hash,
        origin_class, session_kind, tainted_by_external, source_run_id,
        taint_sources_json, created_at_ms
      ) VALUES (
        ${record.id},
        ${record.botThreadId},
        ${record.memory},
        ${record.saveId ?? null},
        ${record.documentId ?? null},
        ${record.episodeId ?? null},
        ${record.claimHash},
        ${record.originClass},
        ${record.sessionKind},
        ${record.taintedByExternal ? 1 : 0},
        ${record.sourceRunId ?? null},
        ${encodeRsiJson(record.taintSources)},
        ${record.createdAtMs}
      )
      ON CONFLICT(id) DO NOTHING
    `.pipe(Effect.ignore);
  }
  return record;
});

export function lookupMemoryProvenance(input: {
  readonly botThreadId: ThreadId;
  readonly memory: "own" | "shared";
  readonly text?: string | undefined;
  readonly saveId?: string | undefined;
}): MemoryProvenanceRecord | undefined {
  if (input.saveId !== undefined) {
    const bySave = provenanceBySaveId.get(input.saveId);
    if (bySave !== undefined) return bySave;
  }
  if (input.text !== undefined) {
    const claimHash = computeProvenanceClaimHash(input.text);
    return provenanceByClaimHash.get(`${input.botThreadId}\0${input.memory}\0${claimHash}`);
  }
  return undefined;
}

export function resetMemoryProvenanceForTest(): void {
  taintedTurns.clear();
  provenanceByClaimHash.clear();
  provenanceBySaveId.clear();
  attachedSql = undefined;
}
