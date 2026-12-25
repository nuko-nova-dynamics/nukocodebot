// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for canonical hypothesis and payload hashing.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RsiDomain, RsiPolicyKind } from "@t3tools/contracts/nuko/rsi";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export type ExperimentLedgerVerdict = "validated" | "rejected" | "inconclusive" | "rolled_back";

export type ExperimentReopenCondition =
  | "new_live_failure"
  | "spend_regime_2x"
  | "code_change_in_target"
  | "owner_reopen";

export interface ExperimentEvidenceWatermark {
  readonly telemetryTurns: number;
  readonly totalUsd7d: number;
  readonly liveEvalCount: number;
  readonly activePolicyVersion: number;
  readonly gitRev?: string | undefined;
}

export interface ExperimentLedgerEntry {
  readonly id: string;
  readonly experimentId: string;
  readonly botThreadId: ThreadId;
  readonly domain: RsiDomain;
  readonly targetArtifact: string;
  readonly hypothesisKey: string;
  readonly changePayloadHash: string;
  readonly verdict: ExperimentLedgerVerdict;
  readonly evidenceSummary: string;
  readonly reopenCondition: ExperimentReopenCondition;
  readonly evidenceWatermark: ExperimentEvidenceWatermark;
  /** Optional SIM problem cluster key grouping related experiments across iterations. */
  readonly problemClusterKey?: string | undefined;
  /** Optional SIM rationale explaining why the change was hypothesized. */
  readonly rationale?: string | undefined;
  /** Optional SIM predicted metric delta before running the experiment. */
  readonly predictedDelta?: Readonly<Record<string, number>> | undefined;
  /** Optional SIM observed metric delta after evaluating the experiment. */
  readonly observedDelta?: Readonly<Record<string, number>> | undefined;
  readonly createdAt: string;
}

interface ExperimentLedgerRow {
  readonly id: string;
  readonly experiment_id: string;
  readonly bot_thread_id: string;
  readonly domain: string;
  readonly target_artifact: string;
  readonly hypothesis_key: string;
  readonly change_payload_hash: string;
  readonly verdict: string;
  readonly evidence_summary: string;
  readonly reopen_condition: string;
  readonly evidence_watermark: string;
  readonly problem_cluster_key?: string | null;
  readonly rationale?: string | null;
  readonly predicted_delta_json?: string | null;
  readonly observed_delta_json?: string | null;
  readonly created_at: string;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

const DEFAULT_WATERMARK: ExperimentEvidenceWatermark = {
  telemetryTurns: 0,
  totalUsd7d: 0,
  liveEvalCount: 0,
  activePolicyVersion: 0,
};

const canonicalJsonStringify = (value: unknown): string => {
  if (value === null) return "null";
  if (typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJsonStringify(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const entry = obj[key];
    if (entry !== undefined && typeof entry !== "function" && typeof entry !== "symbol") {
      pairs.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entry)}`);
    }
  }
  return `{${pairs.join(",")}}`;
};

/**
 * Ledger rows store hashes of policy keys. The owner's profile budget was hashed under its name
 * from before the owner setting, so it keeps that spelling here and old rejections still match.
 */
const FINGERPRINT_KEYS: Readonly<Record<string, string>> = {
  aboutOwnerBudgetChars: "aboutJulioBudgetChars",
};
const fingerprintKey = (key: string) => FINGERPRINT_KEYS[key] ?? key;
const withFingerprintKeys = (value: unknown): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
          fingerprintKey(key),
          entry,
        ]),
      )
    : value;

const parsePlainObject = (value: unknown): Record<string, unknown> | null => {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
};

/**
 * Extracts only the keys in `changePayload` whose canonical value differs from `baselinePolicy`.
 * Ensures full-policy objects (e.g. from `reflect()`) and partial patches produce identical
 * keys and hashes, while unrelated policy tweaks never collide.
 */
export const extractEffectivePolicyPatch = (
  changePayload: unknown,
  baselinePolicy?: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> | null => {
  const payloadObj = parsePlainObject(changePayload);
  if (payloadObj === null) return null;

  const diff = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(payloadObj).sort()) {
    const val = payloadObj[key];
    if (val === undefined) continue;
    if (baselinePolicy !== undefined && baselinePolicy !== null) {
      const hasBase = Object.prototype.hasOwnProperty.call(baselinePolicy, key);
      if (hasBase && canonicalJsonStringify(val) === canonicalJsonStringify(baselinePolicy[key])) {
        continue;
      }
    }
    diff[key] = val;
  }
  return diff;
};

/** The effective patch with both sides keyed as ledger rows were hashed. */
const fingerprintPatch = (
  payload: unknown,
  baselinePolicy?: Readonly<Record<string, unknown>> | null | undefined,
) =>
  extractEffectivePolicyPatch(
    withFingerprintKeys(parsePlainObject(payload) ?? payload),
    baselinePolicy === undefined || baselinePolicy === null
      ? baselinePolicy
      : (withFingerprintKeys(baselinePolicy) as Readonly<Record<string, unknown>>),
  );

export const hashChangePayload = (
  payload: unknown,
  baselinePolicy?: Readonly<Record<string, unknown>> | null | undefined,
): string => {
  if (baselinePolicy !== undefined && baselinePolicy !== null) {
    const effective = fingerprintPatch(payload, baselinePolicy);
    if (effective !== null) {
      return NodeCrypto.createHash("sha256")
        .update(canonicalJsonStringify(effective))
        .digest("hex");
    }
  }
  const normalized =
    typeof payload === "string"
      ? (() => {
          try {
            return canonicalJsonStringify(withFingerprintKeys(JSON.parse(payload)));
          } catch {
            return payload.trim();
          }
        })()
      : canonicalJsonStringify(withFingerprintKeys(payload ?? {}));
  return NodeCrypto.createHash("sha256").update(normalized).digest("hex");
};

const EMPTY_PAYLOAD_HASH = hashChangePayload({});

const normalizeStemTokens = (text: string): ReadonlyArray<string> => {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
  return [...new Set(tokens)].sort().slice(0, 12);
};

export const buildHypothesisKey = (input: {
  readonly domain: RsiDomain;
  readonly targetArtifact: string;
  readonly title: string;
  readonly hypothesis?: string | undefined;
  readonly changePayload?: unknown;
  readonly baselinePolicy?: Readonly<Record<string, unknown>> | null | undefined;
  readonly explicitKey?: string | undefined;
}): string => {
  if (input.explicitKey !== undefined && input.explicitKey.trim() !== "") {
    return input.explicitKey.trim().slice(0, 240);
  }
  const artifact = input.targetArtifact.trim().toLowerCase();
  const effectivePatch = fingerprintPatch(input.changePayload, input.baselinePolicy);
  const payloadKeys =
    effectivePatch === null
      ? []
      : Object.keys(effectivePatch)
          .filter((key) => effectivePatch[key] !== undefined)
          .sort();

  const mechanismPart =
    payloadKeys.length > 0
      ? `keys:${payloadKeys.join(",")}`
      : `tokens:${normalizeStemTokens(`${input.title} ${input.hypothesis ?? ""}`).join(",")}`;

  const digest = NodeCrypto.createHash("sha256")
    .update(`${input.domain}|${artifact}|${mechanismPart}`)
    .digest("hex")
    .slice(0, 16);

  return `${input.domain}:${artifact}:${digest}`.slice(0, 240);
};

const parseWatermark = (raw: string): ExperimentEvidenceWatermark => {
  try {
    const parsed = JSON.parse(raw) as Partial<ExperimentEvidenceWatermark>;
    return {
      telemetryTurns:
        typeof parsed.telemetryTurns === "number" && Number.isFinite(parsed.telemetryTurns)
          ? parsed.telemetryTurns
          : 0,
      totalUsd7d:
        typeof parsed.totalUsd7d === "number" && Number.isFinite(parsed.totalUsd7d)
          ? parsed.totalUsd7d
          : 0,
      liveEvalCount:
        typeof parsed.liveEvalCount === "number" && Number.isFinite(parsed.liveEvalCount)
          ? parsed.liveEvalCount
          : 0,
      activePolicyVersion:
        typeof parsed.activePolicyVersion === "number" &&
        Number.isFinite(parsed.activePolicyVersion)
          ? parsed.activePolicyVersion
          : 0,
      ...(typeof parsed.gitRev === "string" && parsed.gitRev !== ""
        ? { gitRev: parsed.gitRev }
        : {}),
    };
  } catch {
    return DEFAULT_WATERMARK;
  }
};

const parseNumericDeltaRecord = (
  raw: string | null | undefined,
): Readonly<Record<string, number>> | undefined => {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, number> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        out[k] = v;
        count += 1;
      }
    }
    return count > 0 ? out : undefined;
  } catch {
    return undefined;
  }
};

/** Builds a deterministic SIM problem-cluster key for cross-experiment retrieval. */
export const buildProblemClusterKey = (input: {
  readonly domain: RsiDomain;
  readonly targetArtifact: string;
  readonly title: string;
}): string => {
  const tokens = normalizeStemTokens(input.title).slice(0, 4).join("-");
  return `${input.domain}:${input.targetArtifact.trim().toLowerCase()}:${tokens || "general"}`.slice(
    0,
    180,
  );
};

const entryFromRow = (row: ExperimentLedgerRow): ExperimentLedgerEntry => {
  const predictedDelta = parseNumericDeltaRecord(row.predicted_delta_json);
  const observedDelta = parseNumericDeltaRecord(row.observed_delta_json);
  return {
    id: row.id,
    experimentId: row.experiment_id,
    botThreadId: row.bot_thread_id as ThreadId,
    domain: row.domain as RsiDomain,
    targetArtifact: row.target_artifact,
    hypothesisKey: row.hypothesis_key,
    changePayloadHash: row.change_payload_hash,
    verdict: row.verdict as ExperimentLedgerVerdict,
    evidenceSummary: row.evidence_summary,
    reopenCondition: row.reopen_condition as ExperimentReopenCondition,
    evidenceWatermark: parseWatermark(row.evidence_watermark),
    ...(row.problem_cluster_key ? { problemClusterKey: row.problem_cluster_key } : {}),
    ...(row.rationale ? { rationale: row.rationale } : {}),
    ...(predictedDelta !== undefined ? { predictedDelta } : {}),
    ...(observedDelta !== undefined ? { observedDelta } : {}),
    createdAt: row.created_at,
  };
};

const initializedClients = new WeakSet<SqlClient.SqlClient>();
let ledgerSequence = 0;

/**
 * Self-contained additive table creation for the append-only experiment ledger
 * and its monotonic live-eval watermark counter.
 * Uses `CREATE TABLE/TRIGGER IF NOT EXISTS` outside upstream migrations per Nuko Rule 2.
 */
export const ensureExperimentLedgerTable = Effect.fn("NukoRsi.ensureExperimentLedgerTable")(
  function* (sql: SqlClient.SqlClient) {
    if (initializedClients.has(sql)) return;
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_rsi_experiment_ledger (
        id TEXT PRIMARY KEY ON CONFLICT ABORT,
        experiment_id TEXT NOT NULL,
        bot_thread_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        target_artifact TEXT NOT NULL,
        hypothesis_key TEXT NOT NULL,
        change_payload_hash TEXT NOT NULL,
        verdict TEXT NOT NULL,
        evidence_summary TEXT NOT NULL,
        reopen_condition TEXT NOT NULL,
        evidence_watermark TEXT NOT NULL,
        problem_cluster_key TEXT,
        rationale TEXT,
        predicted_delta_json TEXT,
        observed_delta_json TEXT,
        created_at TEXT NOT NULL
      ) WITHOUT ROWID
    `;
    const cols = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('nuko_rsi_experiment_ledger')
    `.pipe(Effect.orElseSucceed(() => []));
    const colSet = new Set(cols.map((c) => c.name));
    if (!colSet.has("problem_cluster_key")) {
      yield* sql`ALTER TABLE nuko_rsi_experiment_ledger ADD COLUMN problem_cluster_key TEXT`.pipe(
        Effect.ignore,
      );
    }
    if (!colSet.has("rationale")) {
      yield* sql`ALTER TABLE nuko_rsi_experiment_ledger ADD COLUMN rationale TEXT`.pipe(
        Effect.ignore,
      );
    }
    if (!colSet.has("predicted_delta_json")) {
      yield* sql`ALTER TABLE nuko_rsi_experiment_ledger ADD COLUMN predicted_delta_json TEXT`.pipe(
        Effect.ignore,
      );
    }
    if (!colSet.has("observed_delta_json")) {
      yield* sql`ALTER TABLE nuko_rsi_experiment_ledger ADD COLUMN observed_delta_json TEXT`.pipe(
        Effect.ignore,
      );
    }
    yield* sql`
      CREATE INDEX IF NOT EXISTS nuko_rsi_experiment_ledger_bot_key_idx
      ON nuko_rsi_experiment_ledger (bot_thread_id, hypothesis_key, created_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS nuko_rsi_experiment_ledger_bot_cluster_idx
      ON nuko_rsi_experiment_ledger (bot_thread_id, problem_cluster_key, created_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS nuko_rsi_experiment_ledger_bot_payload_idx
      ON nuko_rsi_experiment_ledger (bot_thread_id, target_artifact, change_payload_hash, created_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS nuko_rsi_experiment_ledger_experiment_id_idx
      ON nuko_rsi_experiment_ledger (experiment_id)
    `;
    yield* sql`DROP TRIGGER IF EXISTS nuko_rsi_experiment_ledger_no_replace`;
    yield* sql.unsafe(`
      CREATE TRIGGER IF NOT EXISTS nuko_rsi_experiment_ledger_one_result
      BEFORE INSERT ON nuko_rsi_experiment_ledger
      WHEN EXISTS (
        SELECT 1
        FROM nuko_rsi_experiment_ledger
        WHERE id = NEW.id
           OR (
             experiment_id = NEW.experiment_id
             AND NOT (verdict = 'validated' AND NEW.verdict = 'rolled_back')
             AND NOT (verdict = 'inconclusive' AND NEW.verdict <> 'inconclusive')
           )
      )
      BEGIN
        SELECT RAISE(ABORT, 'nuko_rsi_experiment_ledger is append-only');
      END
    `);
    yield* sql.unsafe(`
      CREATE TRIGGER IF NOT EXISTS nuko_rsi_experiment_ledger_no_update
      BEFORE UPDATE ON nuko_rsi_experiment_ledger
      BEGIN
        SELECT RAISE(ABORT, 'nuko_rsi_experiment_ledger is append-only');
      END
    `);
    yield* sql.unsafe(`
      CREATE TRIGGER IF NOT EXISTS nuko_rsi_experiment_ledger_no_delete
      BEFORE DELETE ON nuko_rsi_experiment_ledger
      BEGIN
        SELECT RAISE(ABORT, 'nuko_rsi_experiment_ledger is append-only');
      END
    `);

    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_rsi_live_eval_watermark (
        bot_thread_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        monotonic_events INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bot_thread_id, domain)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_rsi_policy_activation_watermark (
        bot_thread_id TEXT NOT NULL,
        policy_kind TEXT NOT NULL,
        activation_generation INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bot_thread_id, policy_kind)
      )
    `;

    const existingTables = new Set(
      (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('nuko_rsi_live_eval_cases', 'nuko_rsi_policy_versions')
      `).map((row) => row.name),
    );
    if (existingTables.has("nuko_rsi_live_eval_cases")) {
      yield* sql`
        INSERT OR IGNORE INTO nuko_rsi_live_eval_watermark (bot_thread_id, domain, monotonic_events)
        SELECT bot_thread_id, domain, COALESCE(SUM(occurrences), 0)
        FROM nuko_rsi_live_eval_cases
        GROUP BY bot_thread_id, domain
      `;
      yield* sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS nuko_rsi_live_eval_watermark_on_insert
        AFTER INSERT ON nuko_rsi_live_eval_cases
        BEGIN
          INSERT INTO nuko_rsi_live_eval_watermark (bot_thread_id, domain, monotonic_events)
          VALUES (NEW.bot_thread_id, NEW.domain, MAX(1, NEW.occurrences))
          ON CONFLICT (bot_thread_id, domain) DO UPDATE SET
            monotonic_events = nuko_rsi_live_eval_watermark.monotonic_events + MAX(1, NEW.occurrences);
        END
      `);
      yield* sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS nuko_rsi_live_eval_watermark_on_update
        AFTER UPDATE OF occurrences ON nuko_rsi_live_eval_cases
        WHEN NEW.occurrences > OLD.occurrences
        BEGIN
          INSERT INTO nuko_rsi_live_eval_watermark (bot_thread_id, domain, monotonic_events)
          VALUES (NEW.bot_thread_id, NEW.domain, NEW.occurrences - OLD.occurrences)
          ON CONFLICT (bot_thread_id, domain) DO UPDATE SET
            monotonic_events = nuko_rsi_live_eval_watermark.monotonic_events + (NEW.occurrences - OLD.occurrences);
        END
      `);
    }
    if (existingTables.has("nuko_rsi_policy_versions")) {
      yield* sql`
        INSERT OR IGNORE INTO nuko_rsi_policy_activation_watermark (
          bot_thread_id, policy_kind, activation_generation
        )
        SELECT bot_thread_id, policy_kind, COALESCE(MAX(version), 0)
        FROM nuko_rsi_policy_versions
        GROUP BY bot_thread_id, policy_kind
      `;
      yield* sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS nuko_rsi_policy_activation_watermark_on_insert
        AFTER INSERT ON nuko_rsi_policy_versions
        WHEN NEW.active = 1
        BEGIN
          INSERT INTO nuko_rsi_policy_activation_watermark (
            bot_thread_id, policy_kind, activation_generation
          )
          VALUES (NEW.bot_thread_id, NEW.policy_kind, MAX(1, NEW.version))
          ON CONFLICT (bot_thread_id, policy_kind) DO UPDATE SET
            activation_generation = MAX(
              nuko_rsi_policy_activation_watermark.activation_generation + 1,
              NEW.version
            );
        END
      `);
      yield* sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS nuko_rsi_policy_activation_watermark_on_activate
        AFTER UPDATE OF active ON nuko_rsi_policy_versions
        WHEN NEW.active = 1 AND OLD.active != 1
        BEGIN
          INSERT INTO nuko_rsi_policy_activation_watermark (
            bot_thread_id, policy_kind, activation_generation
          )
          VALUES (NEW.bot_thread_id, NEW.policy_kind, MAX(1, NEW.version))
          ON CONFLICT (bot_thread_id, policy_kind) DO UPDATE SET
            activation_generation = nuko_rsi_policy_activation_watermark.activation_generation + 1;
        END
      `);
    }
    if (
      existingTables.has("nuko_rsi_live_eval_cases") &&
      existingTables.has("nuko_rsi_policy_versions")
    ) {
      initializedClients.add(sql);
    }
  },
);

const policyKindForTargetArtifact = (targetArtifact: string): RsiPolicyKind | null => {
  const lower = targetArtifact.trim().toLowerCase();
  if (lower === "policy:memory") return "memory";
  if (lower === "policy:dream") return "dream";
  if (lower === "policy:behavior" || lower.startsWith("hypothesis:")) return "behavior";
  return null;
};

/**
 * Captures the current bot evidence watermark from existing RSI SQLite tables.
 * Uses a monotonic live-eval watermark that survives bounded live-pool eviction,
 * and propagates SQL errors rather than silently falling back to 0.
 */
export const captureEvidenceWatermark = Effect.fn("NukoRsi.captureEvidenceWatermark")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly domain: RsiDomain;
    readonly targetArtifact: string;
    readonly gitRev?: string | undefined;
  },
) {
  yield* ensureExperimentLedgerTable(sql);
  const now = yield* DateTime.now;
  const sevenDaysAgoIso = DateTime.formatIso(
    DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 168 * 3_600_000),
  );

  const telemetryRows = yield* sql<{
    readonly turns: number;
    readonly usd: number;
  }>`
    SELECT COUNT(*) AS turns, COALESCE(SUM(usd_cost), 0) AS usd
    FROM nuko_rsi_telemetry
    WHERE bot_thread_id = ${input.botThreadId}
      AND created_at >= ${sevenDaysAgoIso}
  `;

  const [liveEvalRows, monotonicRows] = yield* Effect.all([
    sql<{ readonly count: number; readonly occ_sum: number }>`
      SELECT COUNT(*) AS count, COALESCE(SUM(occurrences), 0) AS occ_sum
      FROM nuko_rsi_live_eval_cases
      WHERE bot_thread_id = ${input.botThreadId}
        AND domain = ${input.domain}
    `,
    sql<{ readonly monotonic_events: number }>`
      SELECT monotonic_events
      FROM nuko_rsi_live_eval_watermark
      WHERE bot_thread_id = ${input.botThreadId}
        AND domain = ${input.domain}
      LIMIT 1
    `,
  ]);

  const policyKind = policyKindForTargetArtifact(input.targetArtifact);
  const [policyVersionRows, policyGenRows] =
    policyKind === null
      ? [[{ version: 0 }], [{ activation_generation: 0 }]]
      : yield* Effect.all([
          sql<{ readonly version: number }>`
            SELECT COALESCE(MAX(version), 0) AS version
            FROM nuko_rsi_policy_versions
            WHERE bot_thread_id = ${input.botThreadId}
              AND policy_kind = ${policyKind}
              AND active = 1
          `,
          sql<{ readonly activation_generation: number }>`
            SELECT activation_generation
            FROM nuko_rsi_policy_activation_watermark
            WHERE bot_thread_id = ${input.botThreadId}
              AND policy_kind = ${policyKind}
            LIMIT 1
          `,
        ]);

  const telemetryRow = telemetryRows[0];
  const liveCount = Math.max(
    Number(monotonicRows[0]?.monotonic_events ?? 0),
    Number(liveEvalRows[0]?.occ_sum ?? 0),
    Number(liveEvalRows[0]?.count ?? 0),
  );
  const activePolicyGeneration = Math.max(
    Number(policyGenRows[0]?.activation_generation ?? 0),
    Number(policyVersionRows[0]?.version ?? 0),
  );
  const watermark: ExperimentEvidenceWatermark = {
    telemetryTurns: Number(telemetryRow?.turns ?? 0),
    totalUsd7d: Math.round(Number(telemetryRow?.usd ?? 0) * 10_000) / 10_000,
    liveEvalCount: liveCount,
    activePolicyVersion: activePolicyGeneration,
    ...(input.gitRev !== undefined && input.gitRev !== "" ? { gitRev: input.gitRev } : {}),
  };
  return watermark;
});

/**
 * Append-only insert into `nuko_rsi_experiment_ledger`. No update or delete helper is exposed.
 */
export const appendExperimentLedgerEntry = Effect.fn("NukoRsi.appendExperimentLedgerEntry")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly experimentId: string;
      readonly botThreadId: ThreadId;
      readonly domain: RsiDomain;
      readonly targetArtifact: string;
      readonly hypothesisKey: string;
      readonly changePayloadHash: string;
      readonly verdict: ExperimentLedgerVerdict;
      readonly evidenceSummary: string;
      readonly reopenCondition: ExperimentReopenCondition;
      readonly evidenceWatermark: ExperimentEvidenceWatermark;
      readonly problemClusterKey?: string | undefined;
      readonly rationale?: string | undefined;
      readonly predictedDelta?: Readonly<Record<string, number>> | undefined;
      readonly observedDelta?: Readonly<Record<string, number>> | undefined;
      readonly createdAt?: string | undefined;
    },
  ) {
    yield* ensureExperimentLedgerTable(sql);
    const seq = String(++ledgerSequence).padStart(10, "0");
    const id = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.map((uuid) => `led-${seq}-${uuid.replaceAll("-", "").slice(0, 8)}`),
    );
    const createdAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
    const watermarkJson = canonicalJsonStringify(input.evidenceWatermark);
    const summary = input.evidenceSummary.trim().slice(0, 4_000);
    const normalizedArtifact = input.targetArtifact.trim().slice(0, 320);
    const problemClusterKey = input.problemClusterKey?.trim().slice(0, 180) || null;
    const rationale = input.rationale?.trim().slice(0, 2_000) || null;
    const predictedDeltaJson =
      input.predictedDelta !== undefined ? canonicalJsonStringify(input.predictedDelta) : null;
    const observedDeltaJson =
      input.observedDelta !== undefined ? canonicalJsonStringify(input.observedDelta) : null;

    yield* sql`
      INSERT INTO nuko_rsi_experiment_ledger (
        id,
        experiment_id,
        bot_thread_id,
        domain,
        target_artifact,
        hypothesis_key,
        change_payload_hash,
        verdict,
        evidence_summary,
        reopen_condition,
        evidence_watermark,
        problem_cluster_key,
        rationale,
        predicted_delta_json,
        observed_delta_json,
        created_at
      ) VALUES (
        ${id},
        ${input.experimentId},
        ${input.botThreadId},
        ${input.domain},
        ${normalizedArtifact},
        ${input.hypothesisKey.slice(0, 240)},
        ${input.changePayloadHash},
        ${input.verdict},
        ${summary},
        ${input.reopenCondition},
        ${watermarkJson},
        ${problemClusterKey},
        ${rationale},
        ${predictedDeltaJson},
        ${observedDeltaJson},
        ${createdAt}
      )
    `;

    return {
      id,
      experimentId: input.experimentId,
      botThreadId: input.botThreadId,
      domain: input.domain,
      targetArtifact: normalizedArtifact,
      hypothesisKey: input.hypothesisKey.slice(0, 240),
      changePayloadHash: input.changePayloadHash,
      verdict: input.verdict,
      evidenceSummary: summary,
      reopenCondition: input.reopenCondition,
      evidenceWatermark: input.evidenceWatermark,
      ...(problemClusterKey !== null ? { problemClusterKey } : {}),
      ...(rationale !== null ? { rationale } : {}),
      ...(input.predictedDelta !== undefined ? { predictedDelta: input.predictedDelta } : {}),
      ...(input.observedDelta !== undefined ? { observedDelta: input.observedDelta } : {}),
      createdAt,
    } satisfies ExperimentLedgerEntry;
  },
);

/** Retrieves historical SIM ledger entries for a problem cluster, newest first. */
export const listLedgerEntriesByCluster = Effect.fn("NukoRsi.listLedgerEntriesByCluster")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    problemClusterKey: string,
    limit = 10,
  ) {
    yield* ensureExperimentLedgerTable(sql);
    const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));
    const rows = yield* sql<ExperimentLedgerRow>`
      SELECT *
      FROM nuko_rsi_experiment_ledger
      WHERE bot_thread_id = ${botThreadId}
        AND problem_cluster_key = ${problemClusterKey.trim()}
      ORDER BY created_at DESC, id DESC
      LIMIT ${safeLimit}
    `;
    return rows.map(entryFromRow);
  },
);

export const listExperimentLedgerEntries = Effect.fn("NukoRsi.listExperimentLedgerEntries")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    options?: {
      readonly limit?: number | undefined;
      readonly verdicts?: ReadonlyArray<ExperimentLedgerVerdict> | undefined;
    },
  ) {
    yield* ensureExperimentLedgerTable(sql);
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const rows = yield* sql<ExperimentLedgerRow>`
      SELECT *
      FROM nuko_rsi_experiment_ledger
      WHERE bot_thread_id = ${botThreadId}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}
    `;
    const entries = rows.map(entryFromRow);
    if (options?.verdicts === undefined || options.verdicts.length === 0) {
      return entries;
    }
    const allowedVerdicts = new Set(options.verdicts);
    return entries.filter((entry) => allowedVerdicts.has(entry.verdict));
  },
);

export const verifierNeverAnswered = (sql: SqlClient.SqlClient, column: string) =>
  sql`(${sql.or(
    [
      "Verifier timed out after %",
      "Verifier thread % timed out after % without completing.",
      "Verifier thread % ended with status % without a verdict.",
      "Verifier failed while reviewing %",
      "Verifier returned an invalid verdict payload for %",
      "Experiment timed out after 24h%",
      "Autonomous evaluation failed%",
    ].map((pattern) => sql`COALESCE(${sql(column)}, '') LIKE ${pattern}`),
  )})`;

const evaluateReopenCondition = (input: {
  readonly priorEntry: ExperimentLedgerEntry;
  readonly currentWatermark: ExperimentEvidenceWatermark;
  readonly exactPayloadMatch: boolean;
  readonly ownerReopen?: boolean | undefined;
}): { readonly reopened: true; readonly reason: string } | { readonly reopened: false } => {
  if (input.ownerReopen === true) {
    return { reopened: true, reason: "Reopened explicitly by owner." };
  }

  const prior = input.priorEntry.evidenceWatermark;
  const current = input.currentWatermark;
  const policyOrCodeChanged =
    current.activePolicyVersion > prior.activePolicyVersion ||
    (current.gitRev !== undefined && prior.gitRev !== undefined && current.gitRev !== prior.gitRev);

  if (input.priorEntry.reopenCondition === "owner_reopen") {
    return { reopened: false };
  }

  if (input.exactPayloadMatch) {
    if (policyOrCodeChanged) {
      return {
        reopened: true,
        reason: `Target baseline changed (policy v${prior.activePolicyVersion} -> v${current.activePolicyVersion}).`,
      };
    }
    return { reopened: false };
  }

  switch (input.priorEntry.reopenCondition) {
    case "new_live_failure":
      if (current.liveEvalCount >= prior.liveEvalCount + 2) {
        return {
          reopened: true,
          reason: `New live evaluation cases accumulated (${prior.liveEvalCount} -> ${current.liveEvalCount}).`,
        };
      }
      if (policyOrCodeChanged) {
        return {
          reopened: true,
          reason: `Target policy or code version changed since prior ${input.priorEntry.verdict}.`,
        };
      }
      return { reopened: false };

    case "spend_regime_2x": {
      const doubledSpend =
        (prior.totalUsd7d > 0 && current.totalUsd7d >= prior.totalUsd7d * 2) ||
        (prior.totalUsd7d === 0 && current.totalUsd7d >= 1.0);
      if (doubledSpend) {
        return {
          reopened: true,
          reason: `7-day spend regime shifted >= 2x ($${prior.totalUsd7d.toFixed(2)} -> $${current.totalUsd7d.toFixed(2)}).`,
        };
      }
      if (policyOrCodeChanged) {
        return {
          reopened: true,
          reason: `Target policy or code version changed since prior ${input.priorEntry.verdict}.`,
        };
      }
      return { reopened: false };
    }

    case "code_change_in_target":
      if (policyOrCodeChanged) {
        return {
          reopened: true,
          reason: `Target policy or code changed (policy v${prior.activePolicyVersion} -> v${current.activePolicyVersion}).`,
        };
      }
      return { reopened: false };
  }
};

export type ExperimentLedgerCheckResult =
  | {
      readonly allowed: true;
      readonly hypothesisKey: string;
      readonly changePayloadHash: string;
      readonly reopenedFrom?: ExperimentLedgerEntry | undefined;
      readonly reopenReason?: string | undefined;
    }
  | {
      readonly allowed: false;
      readonly hypothesisKey: string;
      readonly changePayloadHash: string;
      readonly priorEntry: ExperimentLedgerEntry;
      readonly reason: string;
    };

/**
 * Checks whether an identical rejected or rolled-back hypothesis is blocked from re-proposal.
 * Resolves exact `(target_artifact, change_payload_hash)` history independently of `hypothesis_key`
 * family history so a newer validated variant B can never shadow an earlier rejection of exact payload A.
 */
export const checkExperimentLedgerBeforePropose = Effect.fn(
  "NukoRsi.checkExperimentLedgerBeforePropose",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly domain: RsiDomain;
    readonly targetArtifact: string;
    readonly title: string;
    readonly hypothesis?: string | undefined;
    readonly changePayload?: unknown;
    readonly baselinePolicy?: Readonly<Record<string, unknown>> | null | undefined;
    readonly explicitHypothesisKey?: string | undefined;
    readonly currentWatermark?: ExperimentEvidenceWatermark | undefined;
    readonly ownerReopen?: boolean | undefined;
  },
) {
  yield* ensureExperimentLedgerTable(sql);
  const normalizedArtifact = input.targetArtifact.trim();
  const hypothesisKey = buildHypothesisKey({
    domain: input.domain,
    targetArtifact: normalizedArtifact,
    title: input.title,
    hypothesis: input.hypothesis,
    changePayload: input.changePayload,
    baselinePolicy: input.baselinePolicy,
    explicitKey: input.explicitHypothesisKey,
  });
  const changePayloadHash = hashChangePayload(input.changePayload ?? {}, input.baselinePolicy);

  const exactRows =
    changePayloadHash !== EMPTY_PAYLOAD_HASH
      ? yield* sql<ExperimentLedgerRow>`
          SELECT *
          FROM nuko_rsi_experiment_ledger
          WHERE bot_thread_id = ${input.botThreadId}
            AND target_artifact = ${normalizedArtifact}
            AND change_payload_hash = ${changePayloadHash}
            AND NOT (verdict = 'rejected' AND ${verifierNeverAnswered(sql, "evidence_summary")})
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `
      : [];

  const familyRows = yield* sql<ExperimentLedgerRow>`
    SELECT *
    FROM nuko_rsi_experiment_ledger
    WHERE bot_thread_id = ${input.botThreadId}
      AND hypothesis_key = ${hypothesisKey}
      AND NOT (verdict = 'rejected' AND ${verifierNeverAnswered(sql, "evidence_summary")})
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `;

  const exactEntry = exactRows[0] === undefined ? null : entryFromRow(exactRows[0]);
  const familyEntry = familyRows[0] === undefined ? null : entryFromRow(familyRows[0]);

  const exactNeedsCheck =
    exactEntry !== null &&
    (exactEntry.verdict === "rejected" || exactEntry.verdict === "rolled_back");
  const familyNeedsCheck =
    familyEntry !== null &&
    (familyEntry.verdict === "rejected" || familyEntry.verdict === "rolled_back");

  if (!exactNeedsCheck && !familyNeedsCheck) {
    return {
      allowed: true as const,
      hypothesisKey,
      changePayloadHash,
    } satisfies ExperimentLedgerCheckResult;
  }

  const currentWatermark =
    input.currentWatermark ??
    (yield* captureEvidenceWatermark(sql, {
      botThreadId: input.botThreadId,
      domain: input.domain,
      targetArtifact: normalizedArtifact,
    }));

  let reopenedFrom: ExperimentLedgerEntry | undefined;
  let reopenReason: string | undefined;

  if (exactNeedsCheck && exactEntry !== null) {
    const exactReopen = evaluateReopenCondition({
      priorEntry: exactEntry,
      currentWatermark,
      exactPayloadMatch: true,
      ownerReopen: input.ownerReopen,
    });
    if (!exactReopen.reopened) {
      return {
        allowed: false as const,
        hypothesisKey,
        changePayloadHash,
        priorEntry: exactEntry,
        reason: `Blocked by experiment ledger: exact payload for "${normalizedArtifact}" was previously ${exactEntry.verdict} (${exactEntry.experimentId}: ${exactEntry.evidenceSummary}). Reopen condition "${exactEntry.reopenCondition}" is not satisfied by current evidence watermark.`,
      } satisfies ExperimentLedgerCheckResult;
    }
    reopenedFrom = exactEntry;
    reopenReason = exactReopen.reason;
  }

  if (familyNeedsCheck && familyEntry !== null && familyEntry.id !== exactEntry?.id) {
    const familyReopen = evaluateReopenCondition({
      priorEntry: familyEntry,
      currentWatermark,
      exactPayloadMatch:
        changePayloadHash !== EMPTY_PAYLOAD_HASH &&
        familyEntry.changePayloadHash === changePayloadHash,
      ownerReopen: input.ownerReopen,
    });
    if (!familyReopen.reopened) {
      return {
        allowed: false as const,
        hypothesisKey,
        changePayloadHash,
        priorEntry: familyEntry,
        reason: `Blocked by experiment ledger: hypothesis "${hypothesisKey}" was previously ${familyEntry.verdict} (${familyEntry.experimentId}: ${familyEntry.evidenceSummary}). Reopen condition "${familyEntry.reopenCondition}" is not satisfied by current evidence watermark.`,
      } satisfies ExperimentLedgerCheckResult;
    }
    reopenedFrom ??= familyEntry;
    reopenReason ??= familyReopen.reason;
  }

  return {
    allowed: true as const,
    hypothesisKey,
    changePayloadHash,
    ...(reopenedFrom === undefined ? {} : { reopenedFrom }),
    ...(reopenReason === undefined ? {} : { reopenReason }),
  } satisfies ExperimentLedgerCheckResult;
});
