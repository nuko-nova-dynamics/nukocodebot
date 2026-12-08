// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses SHA-256 for memory content deduplication.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { MemoryScope } from "./scope.ts";

const MAX_IN_MEMORY_HASHES = 4_000;
const MAX_DEDUPED_IDS = 2_000;

interface StoredHashEntry {
  readonly episodeId: string;
}

const byGroup = new Map<string, Map<string, StoredHashEntry>>();
const dedupedEpisodeIds = new Set<string>();
let attachedSql: SqlClient.SqlClient | undefined;

const normalizeBody = (body: string): string => body.replace(/\s+/gu, " ").trim();

const setBounded = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const addBoundedSet = (set: Set<string>, value: string, limit: number) => {
  set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
};

const totalInMemoryCount = (): number => {
  let total = 0;
  for (const entries of byGroup.values()) total += entries.size;
  return total;
};

const trimInMemory = () => {
  while (totalInMemoryCount() > MAX_IN_MEMORY_HASHES) {
    const firstGroup = byGroup.keys().next().value;
    if (firstGroup === undefined) break;
    const entries = byGroup.get(firstGroup)!;
    const firstHash = entries.keys().next().value;
    if (firstHash !== undefined) entries.delete(firstHash);
    if (entries.size === 0) byGroup.delete(firstGroup);
  }
};

export const memoryContentHash = (
  body: string,
  scope?: MemoryScope,
  sourceLabel?: string,
): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        body: normalizeBody(body),
        scope: scope ?? null,
        sourceLabel: sourceLabel ?? null,
      }),
    )
    .digest("hex");

export const attachContentHashStore = Effect.fn("NukoMemory.attachContentHashStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_content_hashes (
      group_name TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      PRIMARY KEY (group_name, content_hash)
    )
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not create nuko_memory_content_hashes table.", { cause }),
    ),
  );
  attachedSql = sql;
});

export const hasMemoryContentHash = Effect.fn("NukoMemory.hasMemoryContentHash")(function* (
  group: string,
  contentHash: string,
) {
  const groupEntries = byGroup.get(group);
  if (groupEntries?.has(contentHash) === true) return true;
  const sql = attachedSql;
  if (sql === undefined) return false;
  const rows = yield* sql<{ readonly episodeId: string }>`
    SELECT episode_id AS episodeId
    FROM nuko_memory_content_hashes
    WHERE group_name = ${group} AND content_hash = ${contentHash}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const hit = rows[0];
  if (hit === undefined) return false;
  let map = byGroup.get(group);
  if (map === undefined) {
    map = new Map();
    byGroup.set(group, map);
  }
  setBounded(map, contentHash, { episodeId: hit.episodeId }, MAX_IN_MEMORY_HASHES);
  trimInMemory();
  return true;
});

export const recordMemoryContentHash = Effect.fn("NukoMemory.recordMemoryContentHash")(function* (
  group: string,
  contentHash: string,
  episodeId: string,
  savedAt: number,
) {
  let map = byGroup.get(group);
  if (map === undefined) {
    map = new Map();
    byGroup.set(group, map);
  }
  setBounded(map, contentHash, { episodeId }, MAX_IN_MEMORY_HASHES);
  trimInMemory();
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    INSERT INTO nuko_memory_content_hashes (group_name, content_hash, episode_id, saved_at)
    VALUES (${group}, ${contentHash}, ${episodeId}, ${savedAt})
    ON CONFLICT(group_name, content_hash) DO UPDATE SET
      episode_id = excluded.episode_id,
      saved_at = excluded.saved_at
  `.pipe(Effect.ignore);
});

export const recordDedupedEpisodeId = (episodeId: string): void => {
  addBoundedSet(dedupedEpisodeIds, episodeId, MAX_DEDUPED_IDS);
};

export const consumeDedupedEpisodeId = (episodeId: string): boolean =>
  dedupedEpisodeIds.delete(episodeId);

export const forgetMemoryContentHashByEpisode = Effect.fn(
  "NukoMemory.forgetMemoryContentHashByEpisode",
)(function* (group: string, episodeId: string) {
  const map = byGroup.get(group);
  if (map !== undefined) {
    for (const [hash, entry] of map) {
      if (entry.episodeId === episodeId) map.delete(hash);
    }
    if (map.size === 0) byGroup.delete(group);
  }
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    DELETE FROM nuko_memory_content_hashes
    WHERE group_name = ${group} AND episode_id = ${episodeId}
  `.pipe(Effect.ignore);
});

export const clearMemoryContentHashesForGroup = Effect.fn(
  "NukoMemory.clearMemoryContentHashesForGroup",
)(function* (group: string) {
  byGroup.delete(group);
  const sql = attachedSql;
  if (sql === undefined) return;
  yield* sql`
    DELETE FROM nuko_memory_content_hashes
    WHERE group_name = ${group}
  `.pipe(Effect.ignore);
});

export const resetMemoryContentHashesForTest = (): void => {
  byGroup.clear();
  dedupedEpisodeIds.clear();
  attachedSql = undefined;
};
