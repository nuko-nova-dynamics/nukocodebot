// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for deterministic KG node and edge IDs.
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { holdsSecret } from "../memory/secrets.ts";
import { tokenizeForMatching } from "./knowledge.ts";
import { encodeRsiJson } from "./store.ts";

/** Local SQLite causal/bitemporal KG overlay with 2-hop Personalized PageRank retrieval. */

export type KgRelationType =
  | "CAUSED_BY"
  | "SUPERSEDES"
  | "CONTRADICTS"
  | "REQUIRES"
  | "REPLACED_BY"
  | "DEPENDS_ON"
  | "USES";

export interface KgNodeRecord {
  readonly nodeId: string;
  readonly botThreadId: ThreadId;
  readonly scope: "private" | "shared";
  readonly label: string;
  readonly canonicalKey: string;
  readonly nodeType: string;
  readonly aliases: ReadonlyArray<string>;
}

export interface KgEdgeRecord {
  readonly edgeId: string;
  readonly botThreadId: ThreadId;
  readonly scope: "private" | "shared";
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly relationType: KgRelationType;
  readonly claim: string;
  readonly confidence: number;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly ingestedAt: string;
  readonly invalidatedAt: string | null;
  readonly evidence: ReadonlyArray<string>;
}

export interface ExtractedCausalTriple {
  readonly sourceLabel: string;
  readonly targetLabel: string;
  readonly relationType: KgRelationType;
  readonly claim: string;
}

export interface CausalSubgraphHit {
  readonly edgeId: string;
  readonly sourceLabel: string;
  readonly targetLabel: string;
  readonly relationType: KgRelationType;
  readonly text: string;
  /** The backing knowledge claim (else the edge's own), with its scope header, for scope and privacy checks. */
  readonly claim: string;
  readonly citation: string;
  readonly score: number;
  readonly hop: number;
  readonly validFrom: string | null;
  readonly validTo: string | null;
}

const canonicalizeEntity = (label: string): string =>
  label
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

const makeNodeId = (botThreadId: string, scope: string, canonicalKey: string): string =>
  `kgn_${NodeCrypto.createHash("sha256").update(`${botThreadId}\0${scope}\0${canonicalKey}`).digest("hex").slice(0, 16)}`;

// An edge linked to a knowledge row is that row's own edge, so two facts with the same triple keep
// separate edges, and each follows its own row through forget, Undo, contradiction and expiry.
const makeEdgeId = (
  botThreadId: string,
  scope: string,
  sourceNodeId: string,
  relationType: string,
  targetNodeId: string,
  knowledgeId: string | undefined,
): string =>
  `kge_${NodeCrypto.createHash("sha256")
    .update(
      `${botThreadId}\0${scope}\0${sourceNodeId}\0${relationType}\0${targetNodeId}${
        knowledgeId === undefined ? "" : `\0${knowledgeId}`
      }`,
    )
    .digest("hex")
    .slice(0, 16)}`;

const parseStringArray = (raw: string | null | undefined): ReadonlyArray<string> => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && v !== "")
      : [];
  } catch {
    return [];
  }
};

const ensuredClients = new WeakSet<SqlClient.SqlClient>();

/**
 * Creates the graph tables and adds `knowledge_id` to edges from before it existed. When the
 * column is new, links each old edge to its knowledge row where exactly one row of the same Bot
 * and scope holds its claim; an edge left unlinked never reaches live recall.
 */
export const ensureKnowledgeGraphTables = Effect.fn("KnowledgeGraph.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  if (ensuredClients.has(sql)) return;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_kg_nodes (
      node_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'private',
      label TEXT NOT NULL,
      canonical_key TEXT NOT NULL,
      node_type TEXT NOT NULL DEFAULT 'concept',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_kg_nodes_bot_key
    ON nuko_kg_nodes (bot_thread_id, canonical_key)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_kg_edges (
      edge_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'private',
      source_node_id TEXT NOT NULL,
      target_node_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      claim TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.75,
      valid_from TEXT,
      valid_to TEXT,
      ingested_at TEXT NOT NULL,
      invalidated_at TEXT,
      evidence_json TEXT NOT NULL DEFAULT '[]'
    )
  `;
  const edgeColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_kg_edges)`).map(
      (column) => column.name,
    ),
  );
  if (!edgeColumns.has("knowledge_id")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`ALTER TABLE nuko_kg_edges ADD COLUMN knowledge_id TEXT`;
        const hasKnowledge = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_rsi_knowledge'
        `;
        if (hasKnowledge.length > 0) {
          yield* sql`
            UPDATE nuko_kg_edges
            SET knowledge_id = (
              SELECT k.id FROM nuko_rsi_knowledge k
              WHERE k.bot_thread_id = nuko_kg_edges.bot_thread_id
                AND k.scope = nuko_kg_edges.scope
                AND substr(k.claim, 1, 600) = nuko_kg_edges.claim
            )
            WHERE (
              SELECT COUNT(*) FROM nuko_rsi_knowledge k
              WHERE k.bot_thread_id = nuko_kg_edges.bot_thread_id
                AND k.scope = nuko_kg_edges.scope
                AND substr(k.claim, 1, 600) = nuko_kg_edges.claim
            ) = 1
          `;
        }
      }),
    );
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_kg_edges_source
    ON nuko_kg_edges (bot_thread_id, source_node_id, invalidated_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_kg_edges_target
    ON nuko_kg_edges (bot_thread_id, target_node_id, invalidated_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_kg_edges_knowledge
    ON nuko_kg_edges (knowledge_id)
  `;
  ensuredClients.add(sql);
});

const cleanPhrase = (raw: string): string =>
  raw
    .replace(/^(?:the|a|an|our|their|my)\s+/iu, "")
    .replace(/[.,;:!?]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 80);

const SWITCHED_TO_BECAUSE_RE =
  /\b(?:switched|migrated|moved)\s+from\s+([^,;\n]{2,50}?)\s+to\s+([^,;\n]{2,50}?)(?:\s+on\s+\d{4}-\d{2}-\d{2})?\s+(?:because|due\s+to)\s+([^\n]{4,140}?)(?:\.\s|$)/iu;
const SWITCHED_TO_RE =
  /\b(?:switched|migrated|moved)\s+from\s+([^,;\n]{2,50}?)\s+to\s+([^,;\n]{2,50}?)(?:[,;\n]|\.\s|\.$|$)/iu;
const REPLACED_RE =
  /\b([A-Za-z0-9_./-]{2,40}(?:\s+[A-Za-z0-9_./-]{2,30})?)\s+(?:replaced|superseded)\s+([A-Za-z0-9_./-]{2,40}(?:\s+[A-Za-z0-9_./-]{2,30})?)/iu;
const CAUSED_BY_RE =
  /\b([^,;\n]{3,60}?)\s+(?:was\s+)?(?:caused\s+by|triggered\s+by|broke\s+due\s+to|failed\s+because\s+of)\s+([^\n]{3,100}?)(?:\.\s|\.$|$)/iu;
const CAUSED_ACTIVE_RE =
  /\b([^,;\n]{3,70}?)\s+(?:caused|triggered|broke|blocked|led\s+to|resulted\s+in)\s+([^\n]{3,100}?)(?:\.\s|\.$|$)/iu;
const REQUIRES_RE =
  /\b([A-Za-z0-9_./-]{2,40}(?:\s+[A-Za-z0-9_./-]{2,30})?)\s+(?:requires|depends\s+on|needs)\s+([^\n]{3,80}?)(?:\.\s|\.$|$)/iu;

/**
 * Deterministically extracts structured causal/replacement/dependency triples from a claim
 * with zero LLM calls.
 */
export function extractCausalEdgesFromClaim(claim: string): ReadonlyArray<ExtractedCausalTriple> {
  const trimmed = claim.replace(/\s+/gu, " ").trim();
  if (trimmed === "" || holdsSecret(trimmed)) return [];
  const triples: ExtractedCausalTriple[] = [];

  const switchedBecause = SWITCHED_TO_BECAUSE_RE.exec(trimmed);
  if (switchedBecause !== null) {
    const oldEnt = cleanPhrase(switchedBecause[1]!);
    const newEnt = cleanPhrase(switchedBecause[2]!);
    const reason = cleanPhrase(switchedBecause[3]!);
    if (oldEnt && newEnt) {
      triples.push({
        sourceLabel: oldEnt,
        targetLabel: newEnt,
        relationType: "REPLACED_BY",
        claim: trimmed,
      });
      triples.push({
        sourceLabel: newEnt,
        targetLabel: oldEnt,
        relationType: "SUPERSEDES",
        claim: trimmed,
      });
      if (reason) {
        triples.push({
          sourceLabel: newEnt,
          targetLabel: reason,
          relationType: "CAUSED_BY",
          claim: trimmed,
        });
      }
    }
    return triples;
  }

  const switched = SWITCHED_TO_RE.exec(trimmed);
  if (switched !== null) {
    const oldEnt = cleanPhrase(switched[1]!);
    const newEnt = cleanPhrase(switched[2]!);
    if (oldEnt && newEnt) {
      triples.push({
        sourceLabel: oldEnt,
        targetLabel: newEnt,
        relationType: "REPLACED_BY",
        claim: trimmed,
      });
      triples.push({
        sourceLabel: newEnt,
        targetLabel: oldEnt,
        relationType: "SUPERSEDES",
        claim: trimmed,
      });
    }
  }

  const replaced = REPLACED_RE.exec(trimmed);
  if (replaced !== null) {
    const newer = cleanPhrase(replaced[1]!);
    const older = cleanPhrase(replaced[2]!);
    if (newer && older) {
      triples.push({
        sourceLabel: newer,
        targetLabel: older,
        relationType: "SUPERSEDES",
        claim: trimmed,
      });
    }
  }

  const causedBy = CAUSED_BY_RE.exec(trimmed);
  if (causedBy !== null) {
    const effect = cleanPhrase(causedBy[1]!);
    const cause = cleanPhrase(causedBy[2]!);
    if (effect && cause) {
      triples.push({
        sourceLabel: effect,
        targetLabel: cause,
        relationType: "CAUSED_BY",
        claim: trimmed,
      });
    }
  } else {
    const causedActive = CAUSED_ACTIVE_RE.exec(trimmed);
    if (causedActive !== null) {
      const cause = cleanPhrase(causedActive[1]!);
      const effect = cleanPhrase(causedActive[2]!);
      if (cause && effect) {
        triples.push({
          sourceLabel: effect,
          targetLabel: cause,
          relationType: "CAUSED_BY",
          claim: trimmed,
        });
      }
    }
  }

  const requires = REQUIRES_RE.exec(trimmed);
  if (requires !== null) {
    const subject = cleanPhrase(requires[1]!);
    const dep = cleanPhrase(requires[2]!);
    if (subject && dep) {
      triples.push({
        sourceLabel: subject,
        targetLabel: dep,
        relationType: "REQUIRES",
        claim: trimmed,
      });
    }
  }

  return triples;
}

/** Upserts a node in `nuko_kg_nodes` and returns its stable `nodeId`. */
const upsertKgNode = Effect.fn("KnowledgeGraph.upsertNode")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly scope?: "private" | "shared" | undefined;
    readonly label: string;
    readonly nodeType?: string | undefined;
    readonly aliases?: ReadonlyArray<string> | undefined;
    readonly nowIso?: string | undefined;
  },
) {
  yield* ensureKnowledgeGraphTables(sql);
  const scope = input.scope ?? "private";
  const canonicalKey = canonicalizeEntity(input.label);
  const nodeId = makeNodeId(input.botThreadId, scope, canonicalKey || input.label.toLowerCase());
  const nowIso = input.nowIso ?? DateTime.formatIso(yield* DateTime.now);

  const existing = yield* sql<{ readonly aliases_json: string }>`
    SELECT aliases_json FROM nuko_kg_nodes WHERE node_id = ${nodeId}
  `;
  const mergedAliases = [
    ...new Set([
      ...parseStringArray(existing[0]?.aliases_json),
      ...(input.aliases ?? []).map((a) => a.trim()).filter((a) => a !== ""),
    ]),
  ].slice(0, 16);

  yield* sql`
    INSERT INTO nuko_kg_nodes (
      node_id, bot_thread_id, scope, label, canonical_key, node_type, aliases_json, created_at, updated_at
    ) VALUES (
      ${nodeId}, ${input.botThreadId}, ${scope}, ${input.label.trim().slice(0, 120)},
      ${canonicalKey}, ${input.nodeType ?? "concept"}, ${encodeRsiJson(mergedAliases)},
      ${nowIso}, ${nowIso}
    )
    ON CONFLICT(node_id) DO UPDATE SET
      aliases_json = excluded.aliases_json,
      updated_at = excluded.updated_at
  `;
  return nodeId;
});

/** Upserts a bitemporal causal edge between two entities. */
export const upsertCausalEdge = Effect.fn("KnowledgeGraph.upsertEdge")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly scope?: "private" | "shared" | undefined;
    readonly sourceLabel: string;
    readonly targetLabel: string;
    readonly relationType: KgRelationType;
    readonly claim: string;
    readonly confidence?: number | undefined;
    readonly validFrom?: string | null | undefined;
    readonly validTo?: string | null | undefined;
    readonly evidence?: ReadonlyArray<string> | undefined;
    readonly nowIso?: string | undefined;
    readonly sourceAliases?: ReadonlyArray<string> | undefined;
    readonly targetAliases?: ReadonlyArray<string> | undefined;
    /** The knowledge row the claim came from; live recall keeps the edge only while it is. */
    readonly knowledgeId?: string | undefined;
  },
) {
  if (
    holdsSecret(input.claim) ||
    holdsSecret(input.sourceLabel) ||
    holdsSecret(input.targetLabel)
  ) {
    return null;
  }
  yield* ensureKnowledgeGraphTables(sql);
  const scope = input.scope ?? "private";
  const nowIso = input.nowIso ?? DateTime.formatIso(yield* DateTime.now);
  const sourceNodeId = yield* upsertKgNode(sql, {
    botThreadId: input.botThreadId,
    scope,
    label: input.sourceLabel,
    aliases: input.sourceAliases,
    nowIso,
  });
  const targetNodeId = yield* upsertKgNode(sql, {
    botThreadId: input.botThreadId,
    scope,
    label: input.targetLabel,
    aliases: input.targetAliases,
    nowIso,
  });
  const edgeId = makeEdgeId(
    input.botThreadId,
    scope,
    sourceNodeId,
    input.relationType,
    targetNodeId,
    input.knowledgeId,
  );
  const confidence = Math.max(0.1, Math.min(1, input.confidence ?? 0.8));

  yield* sql`
    INSERT INTO nuko_kg_edges (
      edge_id, bot_thread_id, scope, source_node_id, target_node_id, relation_type,
      claim, confidence, valid_from, valid_to, ingested_at, invalidated_at, evidence_json,
      knowledge_id
    ) VALUES (
      ${edgeId}, ${input.botThreadId}, ${scope}, ${sourceNodeId}, ${targetNodeId}, ${input.relationType},
      ${input.claim.slice(0, 600)}, ${confidence}, ${input.validFrom ?? nowIso}, ${input.validTo ?? null},
      ${nowIso}, NULL, ${encodeRsiJson(input.evidence ?? [])}, ${input.knowledgeId ?? null}
    )
    ON CONFLICT(edge_id) DO UPDATE SET
      claim = excluded.claim,
      confidence = MAX(nuko_kg_edges.confidence, excluded.confidence),
      valid_from = COALESCE(excluded.valid_from, nuko_kg_edges.valid_from),
      valid_to = excluded.valid_to,
      invalidated_at = NULL,
      evidence_json = (
        SELECT json_group_array(value) FROM (
          SELECT value FROM json_each(nuko_kg_edges.evidence_json)
          UNION
          SELECT value FROM json_each(excluded.evidence_json)
        )
      )
  `;
  return edgeId;
});

/** Marks an edge invalidated (bitemporal transaction-time end) without destroying history. */
export const invalidateCausalEdge = Effect.fn("KnowledgeGraph.invalidateEdge")(function* (
  sql: SqlClient.SqlClient,
  edgeId: string,
  nowIso?: string | undefined,
) {
  yield* ensureKnowledgeGraphTables(sql);
  const effectiveNowIso = nowIso ?? DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE nuko_kg_edges
    SET invalidated_at = ${effectiveNowIso}, valid_to = COALESCE(valid_to, ${effectiveNowIso})
    WHERE edge_id = ${edgeId}
  `;
});

/** Extracts and stores any causal/dependency edges present in a structured memory claim. */
export const extractAndRecordCausalEdges = Effect.fn("KnowledgeGraph.extractAndRecord")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly scope?: "private" | "shared" | undefined;
    readonly claim: string;
    readonly confidence?: number | undefined;
    readonly validFrom?: string | undefined;
    readonly evidence?: ReadonlyArray<string> | undefined;
    readonly knowledgeId?: string | undefined;
  },
) {
  const triples = extractCausalEdgesFromClaim(input.claim);
  if (triples.length === 0) return [] as ReadonlyArray<string>;
  const ids: string[] = [];
  for (const triple of triples) {
    const id = yield* upsertCausalEdge(sql, {
      botThreadId: input.botThreadId,
      scope: input.scope,
      sourceLabel: triple.sourceLabel,
      targetLabel: triple.targetLabel,
      relationType: triple.relationType,
      claim: triple.claim,
      confidence: input.confidence,
      validFrom: input.validFrom,
      evidence: input.evidence,
      knowledgeId: input.knowledgeId,
    });
    if (id !== null) ids.push(id);
  }
  return ids;
});

/**
 * Executes a fast (<30ms) 2-hop Personalized PageRank traversal over the Bot's local SQLite
 * bitemporal/causal KG to surface multi-hop causal chains, replacements, and prerequisites.
 * Read-only safe (gracefully returns `[]` if KG tables do not exist yet).
 */
export const queryCausalSubgraph = Effect.fn("KnowledgeGraph.querySubgraph")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly query: string;
    readonly maxHops?: number | undefined;
    readonly limit?: number | undefined;
    readonly includeInvalidated?: boolean | undefined;
    readonly atIso?: string | undefined;
    /**
     * Live recall: keep only edges linked to a knowledge row that is still active and unexpired,
     * so a retracted, forgotten, undone, contradicted or expired fact cannot come back through the
     * graph. An unlinked edge is left out.
     */
    readonly requireActiveKnowledge?: boolean | undefined;
  },
): Effect.fn.Return<ReadonlyArray<CausalSubgraphHit>> {
  const queryTokens = new Set(tokenizeForMatching(input.query).filter((t) => t.length >= 2));
  if (queryTokens.size === 0) return [];

  const tableExists = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_kg_edges'
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );
  if (!tableExists) return [];

  const nodes = yield* sql<{
    readonly node_id: string;
    readonly label: string;
    readonly canonical_key: string;
    readonly aliases_json: string;
  }>`
    SELECT node_id, label, canonical_key, aliases_json
    FROM nuko_kg_nodes
    WHERE bot_thread_id = ${input.botThreadId} OR scope = 'shared'
    LIMIT 1000
  `.pipe(Effect.orElseSucceed(() => []));

  if (nodes.length === 0) return [];

  const nodeById = new Map<string, { readonly label: string; readonly canonicalKey: string }>();
  const nodeTokensById = new Map<string, ReadonlySet<string>>();
  const seedScores = new Map<string, number>();

  for (const node of nodes) {
    nodeById.set(node.node_id, { label: node.label, canonicalKey: node.canonical_key });
    const aliases = parseStringArray(node.aliases_json);
    const nodeTokens = new Set(
      tokenizeForMatching([node.label, node.canonical_key, ...aliases].join(" ")).filter(
        (t) => t.length >= 2,
      ),
    );
    nodeTokensById.set(node.node_id, nodeTokens);
    let overlap = 0;
    for (const token of nodeTokens) {
      if (queryTokens.has(token)) overlap += 1;
    }
    if (overlap > 0) {
      seedScores.set(
        node.node_id,
        overlap / Math.max(1, Math.min(nodeTokens.size, queryTokens.size)),
      );
    }
  }
  if (seedScores.size === 0) return [];

  const backingIso = input.atIso ?? DateTime.formatIso(yield* DateTime.now);
  const edges = yield* sql<{
    readonly edge_id: string;
    readonly source_node_id: string;
    readonly target_node_id: string;
    readonly relation_type: string;
    readonly claim: string;
    readonly confidence: number;
    readonly valid_from: string | null;
    readonly valid_to: string | null;
    readonly invalidated_at: string | null;
    readonly knowledge_claim: string | null;
  }>`
    SELECT edge_id, source_node_id, target_node_id, relation_type, claim,
           confidence, valid_from, valid_to, invalidated_at,
           ${
             input.requireActiveKnowledge === true
               ? sql`(SELECT k.claim FROM nuko_rsi_knowledge k WHERE k.id = e.knowledge_id)`
               : sql`NULL`
           } AS knowledge_claim
    FROM nuko_kg_edges e
    WHERE (e.bot_thread_id = ${input.botThreadId} OR e.scope = 'shared')
      AND ${
        input.requireActiveKnowledge === true
          ? sql`EXISTS (
              SELECT 1 FROM nuko_rsi_knowledge k
              WHERE k.id = e.knowledge_id
                AND k.status = 'active'
                AND (k.expires_at IS NULL OR k.expires_at > ${backingIso})
            )`
          : sql`1 = 1`
      }
    LIMIT 2000
  `.pipe(Effect.orElseSucceed(() => []));

  const activeEdges = edges.filter((edge) => {
    if (!input.includeInvalidated && edge.invalidated_at !== null) return false;
    if (input.atIso !== undefined) {
      if (edge.valid_from !== null && edge.valid_from > input.atIso) return false;
      if (edge.valid_to !== null && edge.valid_to < input.atIso) return false;
    }
    return true;
  });
  if (activeEdges.length === 0) return [];

  // Build undirected adjacency for 2-hop Personalized PageRank diffusion.
  const adjacency = new Map<string, Array<(typeof activeEdges)[number]>>();
  const addAdj = (nodeId: string, edge: (typeof activeEdges)[number]) => {
    const list = adjacency.get(nodeId);
    if (list === undefined) adjacency.set(nodeId, [edge]);
    else list.push(edge);
  };
  for (const edge of activeEdges) {
    addAdj(edge.source_node_id, edge);
    addAdj(edge.target_node_id, edge);
  }

  // Soft lexical bridges connect phrasing variants of the same entity (e.g. "handshake" vs "handshake failure").
  const activeNodeIds = [...adjacency.keys()];
  const bridgeNeighbors = new Map<string, Array<string>>();
  for (let i = 0; i < activeNodeIds.length; i += 1) {
    const aId = activeNodeIds[i]!;
    const aTokens = nodeTokensById.get(aId);
    if (aTokens === undefined || aTokens.size < 2) continue;
    for (let j = i + 1; j < activeNodeIds.length; j += 1) {
      const bId = activeNodeIds[j]!;
      const bTokens = nodeTokensById.get(bId);
      if (bTokens === undefined || bTokens.size < 2) continue;
      let shared = 0;
      for (const tok of aTokens) {
        if (bTokens.has(tok)) shared += 1;
      }
      if (shared >= 2) {
        const union = aTokens.size + bTokens.size - shared;
        if (shared / Math.max(1, union) >= 0.6) {
          const listA = bridgeNeighbors.get(aId);
          if (listA === undefined) bridgeNeighbors.set(aId, [bId]);
          else listA.push(bId);
          const listB = bridgeNeighbors.get(bId);
          if (listB === undefined) bridgeNeighbors.set(bId, [aId]);
          else listB.push(aId);
        }
      }
    }
  }

  // Personalized PageRank over up to `maxHops` (default 2) iterations.
  const maxHops = Math.max(1, Math.min(3, input.maxHops ?? 2));
  const damping = 0.72;
  const totalSeed = [...seedScores.values()].reduce((s, v) => s + v, 0) || 1;
  let ranks = new Map<string, number>();
  const hopDistance = new Map<string, number>();
  for (const [nodeId, rawScore] of seedScores) {
    ranks.set(nodeId, rawScore / totalSeed);
    hopDistance.set(nodeId, 0);
  }

  for (let step = 1; step <= maxHops; step += 1) {
    // Propagate rank across soft entity-variant bridges before edge traversal.
    for (const [nodeId, rank] of Array.from(ranks.entries())) {
      const bridges = bridgeNeighbors.get(nodeId);
      if (bridges === undefined) continue;
      for (const targetId of bridges) {
        const transferred = rank * 0.85;
        if ((ranks.get(targetId) ?? 0) < transferred) {
          ranks.set(targetId, transferred);
        }
        const curHop = hopDistance.get(nodeId);
        if (curHop !== undefined && !hopDistance.has(targetId)) {
          hopDistance.set(targetId, curHop);
        }
      }
    }
    const nextRanks = new Map<string, number>();
    for (const [nodeId, rawScore] of seedScores) {
      nextRanks.set(nodeId, ((1 - damping) * rawScore) / totalSeed);
    }
    for (const [nodeId, rank] of ranks) {
      const incident = adjacency.get(nodeId);
      if (incident === undefined || incident.length === 0) continue;
      const share = (damping * rank) / incident.length;
      for (const edge of incident) {
        const neighbor = edge.source_node_id === nodeId ? edge.target_node_id : edge.source_node_id;
        nextRanks.set(neighbor, (nextRanks.get(neighbor) ?? 0) + share * edge.confidence);
        if (!hopDistance.has(neighbor)) hopDistance.set(neighbor, step);
      }
    }
    ranks = nextRanks;
  }

  const hits: CausalSubgraphHit[] = [];
  for (const edge of activeEdges) {
    const srcRank = ranks.get(edge.source_node_id) ?? 0;
    const dstRank = ranks.get(edge.target_node_id) ?? 0;
    const combined = srcRank + dstRank;
    if (combined <= 0) continue;
    const srcHop = hopDistance.get(edge.source_node_id);
    const dstHop = hopDistance.get(edge.target_node_id);
    const hop = Math.min(srcHop ?? maxHops + 1, dstHop ?? maxHops + 1) + 1;
    if (hop > maxHops + 1) continue;

    const srcLabel = nodeById.get(edge.source_node_id)?.label ?? edge.source_node_id;
    const dstLabel = nodeById.get(edge.target_node_id)?.label ?? edge.target_node_id;
    const score = Number(
      Math.min(1, combined * edge.confidence * (hop === 1 ? 1.15 : 0.9)).toFixed(4),
    );
    hits.push({
      edgeId: edge.edge_id,
      sourceLabel: srcLabel,
      targetLabel: dstLabel,
      relationType: edge.relation_type as KgRelationType,
      text: `${srcLabel} ${edge.relation_type} ${dstLabel} (${edge.claim})`,
      // Privacy and scope come from the backing row, whose header a later save may have tightened.
      claim: edge.knowledge_claim ?? edge.claim,
      citation: `kg:${edge.edge_id} (${edge.relation_type}, hop=${hop})`,
      score,
      hop,
      validFrom: edge.valid_from,
      validTo: edge.valid_to,
    });
  }

  const limit = Math.max(1, Math.min(20, input.limit ?? 5));
  return hits.toSorted((a, b) => b.score - a.score || a.hop - b.hop).slice(0, limit);
});
