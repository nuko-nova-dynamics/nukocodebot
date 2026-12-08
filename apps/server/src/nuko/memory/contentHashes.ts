// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses SHA-256 for memory content deduplication.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { MemoryScope } from "./scope.ts";

const MAX_IN_MEMORY_HASHES = 4_000;
const MAX_DEDUPED_IDS = 2_000;

interface StoredHashEntry {
  readonly episodeId: string;
  readonly body: string;
}

const byScope = new Map<string, Map<string, StoredHashEntry>>();
const dedupedEpisodeIds = new Set<string>();
let attachedSql: SqlClient.SqlClient | undefined;

const normalizeBody = (body: string): string => body.replace(/\s+/gu, " ").trim();
const scopeKey = (destination: string, group: string): string => `${destination}\0${group}`;
const dedupKey = (destination: string, group: string, episodeId: string): string =>
  `${destination}\0${group}\0${episodeId}`;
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
  for (const entries of byScope.values()) total += entries.size;
  return total;
};

const trimInMemory = () => {
  while (totalInMemoryCount() > MAX_IN_MEMORY_HASHES) {
    const firstKey = byScope.keys().next().value;
    if (firstKey === undefined) break;
    const entries = byScope.get(firstKey)!;
    const firstHash = entries.keys().next().value;
    if (firstHash !== undefined) entries.delete(firstHash);
    if (entries.size === 0) byScope.delete(firstKey);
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
  attachedSql = sql;
});

export const hasMemoryContentHash = Effect.fn("NukoMemory.hasMemoryContentHash")(function* (
  destination: string,
  group: string,
  contentHash: string,
) {
  const key = scopeKey(destination, group);
  const groupEntries = byScope.get(key);
  if (groupEntries?.has(contentHash) === true) return true;
  const sql = attachedSql;
  if (sql === undefined) return false;
  const rows = yield* sql<{ readonly episodeId: string; readonly body: string }>`
    SELECT episode_id AS episodeId, body
    FROM nuko_memory_content_hashes
    WHERE destination = ${destination} AND group_name = ${group} AND content_hash = ${contentHash}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const hit = rows[0];
  if (hit === undefined) return false;
  let map = byScope.get(key);
  if (map === undefined) {
    map = new Map();
    byScope.set(key, map);
  }
  setBounded(map, contentHash, { episodeId: hit.episodeId, body: hit.body }, MAX_IN_MEMORY_HASHES);
  trimInMemory();
  return true;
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
  setBounded(map, contentHash, { episodeId, body }, MAX_IN_MEMORY_HASHES);
  trimInMemory();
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

export const recordDedupedEpisodeId = (
  destination: string,
  group: string,
  episodeId: string,
): void => {
  addBoundedSet(dedupedEpisodeIds, dedupKey(destination, group, episodeId), MAX_DEDUPED_IDS);
};

export const consumeDedupedEpisodeId = (
  destination: string,
  group: string,
  episodeId: string,
): boolean => dedupedEpisodeIds.delete(dedupKey(destination, group, episodeId));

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

export const resetMemoryContentHashesForTest = (): void => {
  byScope.clear();
  dedupedEpisodeIds.clear();
  attachedSql = undefined;
};
