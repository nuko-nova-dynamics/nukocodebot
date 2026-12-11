// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for memory content deduplication.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { MemoryScope } from "./scope.ts";

const MAX_IN_MEMORY_HASHES = 4_000;
const MAX_IN_MEMORY_REFS = 8_000;

export interface StoredHashEntry {
  readonly episodeId: string;
  readonly body: string;
  readonly savedAt: number;
}

export type ForgetEpisodeRefPlan =
  | { readonly kind: "untracked" }
  | { readonly kind: "shared"; readonly graphitiEpisodeId: string }
  | { readonly kind: "already_released"; readonly graphitiEpisodeId: string }
  | { readonly kind: "last"; readonly graphitiEpisodeId: string };

const byScope = new Map<string, Map<string, StoredHashEntry>>();
const refsByScope = new Map<string, Map<string, string>>();
let attachedSql: SqlClient.SqlClient | undefined;

const normalizeBody = (body: string): string => body.replace(/\s+/gu, " ").trim();
const scopeKey = (destination: string, group: string): string => `${destination}\0${group}`;
const normalizeEpisodeId = (episodeId: string): string => episodeId.replace(/^nuko:/u, "");

const setBounded = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const totalInMemoryCount = <V>(scopes: Map<string, Map<string, V>>): number => {
  let total = 0;
  for (const entries of scopes.values()) total += entries.size;
  return total;
};

const trimInMemory = <V>(scopes: Map<string, Map<string, V>>, limit: number) => {
  while (totalInMemoryCount(scopes) > limit) {
    const firstKey = scopes.keys().next().value;
    if (firstKey === undefined) break;
    const entries = scopes.get(firstKey)!;
    const firstEntry = entries.keys().next().value;
    if (firstEntry !== undefined) entries.delete(firstEntry);
    if (entries.size === 0) scopes.delete(firstKey);
  }
};

export const memoryContentHash = (
  body: string,
  scope?: MemoryScope,
  sourceLabel?: string,
  until?: string,
): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        body: normalizeBody(body),
        scope: scope ?? null,
        sourceLabel: sourceLabel ?? null,
        until: until?.trim() || null,
      }),
    )
    .digest("hex");

export const attachContentHashStore = Effect.fn("NukoMemory.attachContentHashStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_content_hashes (
      destination TEXT NOT NULL,
      group_name TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      saved_at INTEGER NOT NULL,
      PRIMARY KEY (destination, group_name, content_hash)
    )
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not create nuko_memory_content_hashes table.", { cause }),
    ),
  );
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_episode_refs (
      destination TEXT NOT NULL,
      group_name TEXT NOT NULL,
      ref_episode_id TEXT NOT NULL,
      graphiti_episode_id TEXT NOT NULL,
      PRIMARY KEY (destination, group_name, ref_episode_id)
    )
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not create nuko_memory_episode_refs table.", { cause }),
    ),
  );
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_episode_refs_target
    ON nuko_memory_episode_refs (destination, group_name, graphiti_episode_id)
  `.pipe(Effect.ignore);
  attachedSql = sql;
});

export const getMemoryContentHash = Effect.fn("NukoMemory.getMemoryContentHash")(function* (
  destination: string,
  group: string,
  contentHash: string,
) {
  const key = scopeKey(destination, group);
  const cached = byScope.get(key)?.get(contentHash);
  if (cached !== undefined) return cached;
  const sql = attachedSql;
  if (sql === undefined) return undefined;
  const rows = yield* sql<{
    readonly episodeId: string;
    readonly body: string;
    readonly savedAt: number;
  }>`
    SELECT episode_id AS episodeId, body, saved_at AS savedAt
    FROM nuko_memory_content_hashes
    WHERE destination = ${destination} AND group_name = ${group} AND content_hash = ${contentHash}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const hit = rows[0];
  if (hit === undefined) return undefined;
  let map = byScope.get(key);
  if (map === undefined) {
    map = new Map();
    byScope.set(key, map);
  }
  const entry: StoredHashEntry = {
    episodeId: hit.episodeId,
    body: hit.body,
    savedAt: Number(hit.savedAt),
  };
  setBounded(map, contentHash, entry, MAX_IN_MEMORY_HASHES);
  trimInMemory(byScope, MAX_IN_MEMORY_HASHES);
  return entry;
});

export const addMemoryEpisodeRef = Effect.fn("NukoMemory.addMemoryEpisodeRef")(function* (
  destination: string,
  group: string,
  refEpisodeId: string,
  graphitiEpisodeId: string,
) {
  const key = scopeKey(destination, group);
  let refs = refsByScope.get(key);
  if (refs === undefined) {
    refs = new Map();
    refsByScope.set(key, refs);
  }
  setBounded(refs, refEpisodeId, graphitiEpisodeId, MAX_IN_MEMORY_REFS);
  trimInMemory(refsByScope, MAX_IN_MEMORY_REFS);
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    INSERT INTO nuko_memory_episode_refs (destination, group_name, ref_episode_id, graphiti_episode_id)
    VALUES (${destination}, ${group}, ${refEpisodeId}, ${graphitiEpisodeId})
    ON CONFLICT(destination, group_name, ref_episode_id) DO UPDATE SET
      graphiti_episode_id = excluded.graphiti_episode_id
  `.pipe(Effect.ignore);
});

export const recordMemoryContentHash = Effect.fn("NukoMemory.recordMemoryContentHash")(function* (
  destination: string,
  group: string,
  contentHash: string,
  episodeId: string,
  body: string,
  savedAt: number,
) {
  const key = scopeKey(destination, group);
  let map = byScope.get(key);
  if (map === undefined) {
    map = new Map();
    byScope.set(key, map);
  }
  setBounded(map, contentHash, { episodeId, body, savedAt }, MAX_IN_MEMORY_HASHES);
  trimInMemory(byScope, MAX_IN_MEMORY_HASHES);
  yield* addMemoryEpisodeRef(destination, group, episodeId, episodeId);
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    INSERT INTO nuko_memory_content_hashes (destination, group_name, content_hash, episode_id, body, saved_at)
    VALUES (${destination}, ${group}, ${contentHash}, ${episodeId}, ${body}, ${savedAt})
    ON CONFLICT(destination, group_name, content_hash) DO UPDATE SET
      episode_id = excluded.episode_id,
      body = excluded.body,
      saved_at = excluded.saved_at
  `.pipe(Effect.ignore);
});

export const planForgetEpisodeRef = Effect.fn("NukoMemory.planForgetEpisodeRef")(function* (
  destination: string,
  group: string,
  refEpisodeId: string,
): Effect.fn.Return<ForgetEpisodeRefPlan> {
  const sql = attachedSql;
  if (sql !== undefined) {
    const sqlPlan = yield* Effect.gen(function* () {
      const owned = yield* sql<{ readonly graphitiEpisodeId: string }>`
        SELECT graphiti_episode_id AS graphitiEpisodeId
        FROM nuko_memory_episode_refs
        WHERE destination = ${destination}
          AND group_name = ${group}
          AND ref_episode_id = ${refEpisodeId}
        LIMIT 1
      `;
      const target = owned[0]?.graphitiEpisodeId;
      if (target !== undefined) {
        const others = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM nuko_memory_episode_refs
          WHERE destination = ${destination}
            AND group_name = ${group}
            AND graphiti_episode_id = ${target}
            AND ref_episode_id <> ${refEpisodeId}
        `;
        return (others[0]?.count ?? 0) > 0
          ? ({ kind: "shared", graphitiEpisodeId: target } as const)
          : ({ kind: "last", graphitiEpisodeId: target } as const);
      }
      const stillReferenced = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM nuko_memory_episode_refs
        WHERE destination = ${destination}
          AND group_name = ${group}
          AND graphiti_episode_id = ${refEpisodeId}
      `;
      if ((stillReferenced[0]?.count ?? 0) > 0) {
        return { kind: "already_released", graphitiEpisodeId: refEpisodeId } as const;
      }
      return { kind: "untracked" } as const;
    }).pipe(Effect.option);
    if (sqlPlan._tag === "Some") return sqlPlan.value;
  }

  const refs = refsByScope.get(scopeKey(destination, group));
  if (refs === undefined) return { kind: "untracked" };
  const target = refs.get(refEpisodeId);
  if (target !== undefined) {
    for (const [otherRef, otherTarget] of refs) {
      if (otherRef !== refEpisodeId && otherTarget === target) {
        return { kind: "shared", graphitiEpisodeId: target };
      }
    }
    return { kind: "last", graphitiEpisodeId: target };
  }
  for (const otherTarget of refs.values()) {
    if (otherTarget === refEpisodeId) {
      return { kind: "already_released", graphitiEpisodeId: refEpisodeId };
    }
  }
  return { kind: "untracked" };
});

export const removeMemoryEpisodeRef = Effect.fn("NukoMemory.removeMemoryEpisodeRef")(function* (
  destination: string,
  group: string,
  refEpisodeId: string,
) {
  const key = scopeKey(destination, group);
  const refs = refsByScope.get(key);
  if (refs !== undefined) {
    refs.delete(refEpisodeId);
    if (refs.size === 0) refsByScope.delete(key);
  }
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    DELETE FROM nuko_memory_episode_refs
    WHERE destination = ${destination}
      AND group_name = ${group}
      AND ref_episode_id = ${refEpisodeId}
  `.pipe(Effect.ignore);
});

export const forgetMemoryContentHash = Effect.fn("NukoMemory.forgetMemoryContentHash")(function* (
  destination: string,
  group: string,
  contentHash: string,
) {
  const key = scopeKey(destination, group);
  const map = byScope.get(key);
  if (map !== undefined) {
    map.delete(contentHash);
    if (map.size === 0) byScope.delete(key);
  }
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    DELETE FROM nuko_memory_content_hashes
    WHERE destination = ${destination}
      AND group_name = ${group}
      AND content_hash = ${contentHash}
  `.pipe(Effect.ignore);
});

export const forgetMemoryContentHashByEpisode = Effect.fn(
  "NukoMemory.forgetMemoryContentHashByEpisode",
)(function* (destination: string, group: string, episodeId: string) {
  const normalizedTarget = normalizeEpisodeId(episodeId);
  const key = scopeKey(destination, group);
  const map = byScope.get(key);
  if (map !== undefined) {
    for (const [hash, entry] of map) {
      if (normalizeEpisodeId(entry.episodeId) === normalizedTarget) map.delete(hash);
    }
    if (map.size === 0) byScope.delete(key);
  }
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    DELETE FROM nuko_memory_content_hashes
    WHERE destination = ${destination}
      AND group_name = ${group}
      AND (episode_id = ${episodeId} OR episode_id = ${normalizedTarget})
  `.pipe(Effect.ignore);
});

export const forgetMemoryContentHashesByEpisodes = Effect.fn(
  "NukoMemory.forgetMemoryContentHashesByEpisodes",
)(function* (destination: string, group: string, episodeIds: ReadonlyArray<string>) {
  for (const episodeId of episodeIds) {
    yield* forgetMemoryContentHashByEpisode(destination, group, episodeId);
  }
});

/**
 * Surgically removes only hashes in `(destination, group)` whose stored saved body matches
 * `predicate`, without wiping unrelated hashes in the same group (such as `nuko-shared`).
 */
export const forgetMemoryContentHashesMatching = Effect.fn(
  "NukoMemory.forgetMemoryContentHashesMatching",
)(function* (destination: string, group: string, predicate: (body: string) => boolean) {
  const key = scopeKey(destination, group);
  const map = byScope.get(key);
  if (map !== undefined) {
    for (const [hash, entry] of map) {
      if (entry.body !== "" && predicate(entry.body)) map.delete(hash);
    }
    if (map.size === 0) byScope.delete(key);
  }
  const sql = attachedSql;
  if (sql === undefined) return;
  const rows = yield* sql<{ readonly contentHash: string; readonly body: string }>`
    SELECT content_hash AS contentHash, body
    FROM nuko_memory_content_hashes
    WHERE destination = ${destination} AND group_name = ${group}
  `.pipe(Effect.orElseSucceed(() => []));
  for (const row of rows) {
    if (row.body !== "" && predicate(row.body)) {
      yield* sql`
        DELETE FROM nuko_memory_content_hashes
        WHERE destination = ${destination}
          AND group_name = ${group}
          AND content_hash = ${row.contentHash}
      `.pipe(Effect.ignore);
    }
  }
});

export const clearInMemoryContentHashCachesForTest = (): void => {
  byScope.clear();
  refsByScope.clear();
};

export const resetMemoryContentHashesForTest = (): void => {
  byScope.clear();
  refsByScope.clear();
  attachedSql = undefined;
};
