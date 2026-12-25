import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nearDuplicate } from "./hygiene.ts";

export interface MemoryExpiryEntry {
  readonly bot: ThreadId;
  readonly memory: "own" | "shared";
  readonly text: string;
  readonly expiresAtMs: number;
  readonly documentId?: string | undefined;
  readonly episodeId?: string | undefined;
  readonly saveId?: string | undefined;
}

const entries: Array<MemoryExpiryEntry> = [];
const byDocumentId = new Map<string, Array<MemoryExpiryEntry>>();
const byEpisodeId = new Map<string, Array<MemoryExpiryEntry>>();
const byScope = new Map<string, Array<MemoryExpiryEntry>>();
const byScopeText = new Map<string, Array<MemoryExpiryEntry>>();
let attachedSql: SqlClient.SqlClient | undefined;

const normalizeEpisodeId = (episodeId: string): string => episodeId.replace(/[^\w.:-]/gu, "-");

const scopeBucketKey = (memory: "own" | "shared", bot: ThreadId): string =>
  memory === "shared" ? "shared" : `own:${bot}`;

const normalizeExpiryTextKey = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

const scopeTextKey = (memory: "own" | "shared", bot: ThreadId, text: string): string =>
  `${scopeBucketKey(memory, bot)}\0${normalizeExpiryTextKey(text)}`;

const pushBucket = (
  map: Map<string, Array<MemoryExpiryEntry>>,
  key: string,
  entry: MemoryExpiryEntry,
) => {
  let bucket = map.get(key);
  if (bucket === undefined) {
    bucket = [];
    map.set(key, bucket);
  }
  bucket.push(entry);
};

const rebuildIndexes = (): void => {
  byDocumentId.clear();
  byEpisodeId.clear();
  byScope.clear();
  byScopeText.clear();
  for (const entry of entries) {
    pushBucket(byScope, scopeBucketKey(entry.memory, entry.bot), entry);
    pushBucket(byScopeText, scopeTextKey(entry.memory, entry.bot, entry.text), entry);
    if (entry.documentId !== undefined) pushBucket(byDocumentId, entry.documentId, entry);
    if (entry.episodeId !== undefined) pushBucket(byEpisodeId, entry.episodeId, entry);
  }
};

const addIndexedEntry = (entry: MemoryExpiryEntry): void => {
  entries.push(entry);
  pushBucket(byScope, scopeBucketKey(entry.memory, entry.bot), entry);
  pushBucket(byScopeText, scopeTextKey(entry.memory, entry.bot, entry.text), entry);
  if (entry.documentId !== undefined) pushBucket(byDocumentId, entry.documentId, entry);
  if (entry.episodeId !== undefined) pushBucket(byEpisodeId, entry.episodeId, entry);
};

const sameScope = (
  entry: MemoryExpiryEntry,
  memory: "own" | "shared",
  bot?: ThreadId | undefined,
) => entry.memory === memory && (memory === "shared" || bot === undefined || entry.bot === bot);

const classifyReplacement = (
  existing: {
    readonly documentId?: string | null | undefined;
    readonly episodeId?: string | null | undefined;
    readonly saveId?: string | null | undefined;
  },
  input: {
    readonly documentId?: string | undefined;
    readonly episodeId?: string | undefined;
    readonly saveId?: string | undefined;
  },
): "delete" | "detachDocument" | "keep" => {
  if (input.saveId !== undefined && existing.saveId === input.saveId) return "delete";
  if (
    input.episodeId !== undefined &&
    existing.episodeId === input.episodeId &&
    (input.saveId === undefined || existing.saveId == null || existing.saveId === input.saveId)
  ) {
    return "delete";
  }
  if (input.documentId !== undefined && existing.documentId === input.documentId) {
    // A repeat automatic save reuses the Hindsight document id while creating a new Graphiti
    // episode. Detach the old row's document_id instead of deleting it so its surviving episode
    // keeps its expiry.
    if (existing.episodeId != null && existing.episodeId !== input.episodeId) {
      return "detachDocument";
    }
    return "delete";
  }
  return "keep";
};

/** nuko: Whether the expiry store was read, so a line it holds no expiry for is known permanent. */
export const expiryStoreAttached = (): boolean => attachedSql !== undefined;

export const attachExpiryStore = Effect.fn("MemoryExpiries.attachStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_expiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_thread_id TEXT NOT NULL,
      memory TEXT NOT NULL,
      text TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      document_id TEXT,
      episode_id TEXT,
      save_id TEXT
    )
  `;
  const present = new Set(
    (yield* sql<{ name: string }>`PRAGMA table_info(nuko_memory_expiries)`).map(
      (column) => column.name,
    ),
  );
  if (!present.has("episode_id")) {
    yield* sql.unsafe("ALTER TABLE nuko_memory_expiries ADD COLUMN episode_id TEXT");
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_expiries_scope
    ON nuko_memory_expiries (memory, bot_thread_id)
  `.pipe(Effect.ignore);
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_expiries_doc
    ON nuko_memory_expiries (document_id)
  `.pipe(Effect.ignore);
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_expiries_episode
    ON nuko_memory_expiries (episode_id)
  `.pipe(Effect.ignore);
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_nuko_memory_expiries_save
    ON nuko_memory_expiries (save_id)
  `.pipe(Effect.ignore);
  attachedSql = sql;
  const rows = yield* sql<{
    bot_thread_id: string;
    memory: string;
    text: string;
    expires_at_ms: number;
    document_id: string | null;
    episode_id: string | null;
    save_id: string | null;
  }>`SELECT bot_thread_id, memory, text, expires_at_ms, document_id, episode_id, save_id FROM nuko_memory_expiries`;
  entries.length = 0;
  for (const row of rows) {
    if (row.memory !== "own" && row.memory !== "shared") continue;
    entries.push({
      bot: ThreadId.make(row.bot_thread_id),
      memory: row.memory,
      text: row.text,
      expiresAtMs: row.expires_at_ms,
      ...(row.document_id === null ? {} : { documentId: row.document_id }),
      ...(row.episode_id === null ? {} : { episodeId: row.episode_id }),
      ...(row.save_id === null ? {} : { saveId: row.save_id }),
    });
  }
  rebuildIndexes();
});

/**
 * Records or replaces the expiry for one specific saved source (`saveId`, `documentId`, or
 * `episodeId`). Independent saves never delete another source's expiry by wording alone, so
 * surviving copies in other engines keep their expiry.
 */
export const recordMemoryExpiry = Effect.fn("MemoryExpiries.record")(function* (input: {
  readonly bot: ThreadId;
  readonly memory: "own" | "shared";
  readonly text: string;
  readonly expiresAtMs: number | undefined;
  readonly documentId?: string | undefined;
  readonly episodeId?: string | undefined;
  readonly saveId?: string | undefined;
}) {
  const episodeId = input.episodeId === undefined ? undefined : normalizeEpisodeId(input.episodeId);
  const matchSpec = {
    documentId: input.documentId,
    episodeId,
    saveId: input.saveId,
  };
  if (attachedSql !== undefined) {
    const sql = attachedSql;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const scopeRows =
          input.memory === "shared"
            ? yield* sql<{
                id: number;
                document_id: string | null;
                episode_id: string | null;
                save_id: string | null;
              }>`
                SELECT id, document_id, episode_id, save_id FROM nuko_memory_expiries
                WHERE memory = 'shared'
              `
            : yield* sql<{
                id: number;
                document_id: string | null;
                episode_id: string | null;
                save_id: string | null;
              }>`
                SELECT id, document_id, episode_id, save_id FROM nuko_memory_expiries
                WHERE memory = 'own' AND bot_thread_id = ${input.bot}
              `;
        const deleteIds: Array<number> = [];
        const detachDocIds: Array<number> = [];
        for (const row of scopeRows) {
          const action = classifyReplacement(
            {
              documentId: row.document_id,
              episodeId: row.episode_id,
              saveId: row.save_id,
            },
            matchSpec,
          );
          if (action === "delete") deleteIds.push(row.id);
          else if (action === "detachDocument") detachDocIds.push(row.id);
        }
        if (deleteIds.length === 0 && detachDocIds.length === 0 && input.expiresAtMs === undefined)
          return;
        if (deleteIds.length > 0) {
          yield* sql`DELETE FROM nuko_memory_expiries WHERE ${sql.in("id", deleteIds)}`;
        }
        if (detachDocIds.length > 0) {
          yield* sql`UPDATE nuko_memory_expiries SET document_id = NULL WHERE ${sql.in("id", detachDocIds)}`;
        }
        if (input.expiresAtMs !== undefined) {
          yield* sql`
            INSERT INTO nuko_memory_expiries (bot_thread_id, memory, text, expires_at_ms, document_id, episode_id, save_id)
            VALUES (${input.bot}, ${input.memory}, ${input.text}, ${input.expiresAtMs},
              ${input.documentId ?? null}, ${episodeId ?? null}, ${input.saveId ?? null})
          `;
        }
      }),
    );
  }
  let mutatedExisting = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const existing = entries[i]!;
    if (!sameScope(existing, input.memory, input.bot)) continue;
    const action = classifyReplacement(existing, matchSpec);
    if (action === "delete") {
      entries.splice(i, 1);
      mutatedExisting = true;
    } else if (action === "detachDocument") {
      const { documentId: _dropped, ...rest } = existing;
      entries[i] = rest;
      mutatedExisting = true;
    }
  }
  if (mutatedExisting) {
    rebuildIndexes();
  }
  if (input.expiresAtMs !== undefined) {
    addIndexedEntry({
      bot: input.bot,
      memory: input.memory,
      text: input.text,
      expiresAtMs: input.expiresAtMs,
      ...(input.documentId === undefined ? {} : { documentId: input.documentId }),
      ...(episodeId === undefined ? {} : { episodeId }),
      ...(input.saveId === undefined ? {} : { saveId: input.saveId }),
    });
  }
});

export const rebindMemoryExpiryEpisode = Effect.fn("MemoryExpiries.rebindEpisode")(function* (
  fromEpisodeId: string,
  toEpisodeId: string,
) {
  const fromNormalized = normalizeEpisodeId(fromEpisodeId);
  const toNormalized = normalizeEpisodeId(toEpisodeId);
  if (fromNormalized === toNormalized) return;
  if (attachedSql !== undefined) {
    yield* attachedSql`
      UPDATE nuko_memory_expiries
      SET episode_id = ${toNormalized}
      WHERE episode_id = ${fromNormalized}
    `.pipe(Effect.ignore);
  }
  let mutated = false;
  for (let i = 0; i < entries.length; i += 1) {
    const existing = entries[i]!;
    if (existing.episodeId === fromNormalized) {
      entries[i] = { ...existing, episodeId: toNormalized };
      mutated = true;
    }
  }
  if (mutated) rebuildIndexes();
});

export const removeMemoryExpiryBySaveId = Effect.fn("MemoryExpiries.removeBySaveId")(function* (
  saveId: string,
) {
  if (attachedSql !== undefined) {
    yield* attachedSql`DELETE FROM nuko_memory_expiries WHERE save_id = ${saveId}`;
  }
  let mutated = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.saveId === saveId) {
      entries.splice(i, 1);
      mutated = true;
    }
  }
  if (mutated) rebuildIndexes();
});

/**
 * Authoritative expiry timestamp for a recalled fact, matched by exact source id (`documentId`
 * or `episodeId`) first via O(1) Map indexes. When a source id is known, entries belonging to a
 * different source id never match by wording alone.
 */
export function expiryForRecalledMemory(input: {
  readonly memory: "own" | "shared" | "archive";
  readonly bot?: ThreadId | undefined;
  readonly text: string;
  readonly documentId?: string | null | undefined;
  readonly episodeId?: string | null | undefined;
}): number | undefined {
  const memory = input.memory;
  if (memory === "archive") return undefined;
  if (input.documentId != null) {
    const byDoc = byDocumentId
      .get(input.documentId)
      ?.find((entry) => sameScope(entry, memory, input.bot));
    if (byDoc !== undefined) return byDoc.expiresAtMs;
  }
  if (input.episodeId != null) {
    const normalized = normalizeEpisodeId(input.episodeId);
    const byEpisode = byEpisodeId
      .get(normalized)
      ?.find((entry) => sameScope(entry, memory, input.bot));
    if (byEpisode !== undefined) return byEpisode.expiresAtMs;
  }
  if (memory === "shared" || input.bot !== undefined) {
    const exactKey =
      memory === "shared"
        ? `shared\0${normalizeExpiryTextKey(input.text)}`
        : scopeTextKey("own", input.bot!, input.text);
    const exactMatch = byScopeText
      .get(exactKey)
      ?.find(
        (entry) =>
          sameScope(entry, memory, input.bot) &&
          (input.documentId == null
            ? true
            : entry.documentId === undefined && entry.episodeId === undefined) &&
          (input.episodeId == null
            ? true
            : entry.episodeId === undefined && entry.documentId === undefined),
      );
    if (exactMatch !== undefined) return exactMatch.expiresAtMs;
  }
  const candidates =
    memory === "shared"
      ? (byScope.get("shared") ?? [])
      : input.bot !== undefined
        ? (byScope.get(scopeBucketKey("own", input.bot)) ?? [])
        : entries;
  const byText = candidates.find(
    (entry) =>
      sameScope(entry, memory, input.bot) &&
      (input.documentId == null
        ? true
        : entry.documentId === undefined && entry.episodeId === undefined) &&
      (input.episodeId == null
        ? true
        : entry.episodeId === undefined && entry.documentId === undefined) &&
      nearDuplicate(entry.text, input.text),
  );
  return byText?.expiresAtMs;
}

/**
 * nuko: The expiry store's expiry for one stored fact by its exact document id only, for the
 * nightly cleanup; a row matched by wording never counts as proof that a fact ends.
 */
export function expiryForDocument(input: {
  readonly memory: "own" | "shared";
  readonly bot: ThreadId;
  readonly documentId: string | null | undefined;
}): number | undefined {
  if (input.documentId == null) return undefined;
  return byDocumentId
    .get(input.documentId)
    ?.find((entry) => sameScope(entry, input.memory, input.bot))?.expiresAtMs;
}

export type EpisodeExpiry =
  | { readonly kind: "expires"; readonly expiresAtMs: number }
  | { readonly kind: "permanent" }
  | { readonly kind: "unknown" };

/**
 * Expiry for Graphiti episodes: `expires` when every episode expires, `permanent` when a
 * permanent episode reinforces an expiring one, and `unknown` when none have stored expiries.
 */
export function expiryForEpisodes(input: {
  readonly memory: "own" | "shared" | "archive";
  readonly bot?: ThreadId | undefined;
  readonly episodeIds: ReadonlyArray<string>;
}): EpisodeExpiry {
  const memory = input.memory;
  if (memory === "archive" || input.episodeIds.length === 0) return { kind: "unknown" };
  let latest: number | undefined;
  let anyExpired = false;
  let anyPermanent = false;
  for (const rawId of input.episodeIds) {
    const normalized = normalizeEpisodeId(rawId);
    const entry = byEpisodeId
      .get(normalized)
      ?.find((candidate) => sameScope(candidate, memory, input.bot));
    if (entry === undefined) {
      anyPermanent = true;
    } else {
      anyExpired = true;
      if (latest === undefined || entry.expiresAtMs > latest) latest = entry.expiresAtMs;
    }
  }
  if (!anyExpired) return { kind: "unknown" };
  return anyPermanent ? { kind: "permanent" } : { kind: "expires", expiresAtMs: latest! };
}

export function resetMemoryExpiriesForTest(): void {
  entries.length = 0;
  byDocumentId.clear();
  byEpisodeId.clear();
  byScope.clear();
  byScopeText.clear();
  attachedSql = undefined;
}
