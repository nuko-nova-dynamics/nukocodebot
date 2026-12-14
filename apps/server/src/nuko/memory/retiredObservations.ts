// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for O(1) retired-observation claim indexing.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nearDuplicate, stripRecallMetaSuffix } from "./hygiene.ts";
import {
  type MemoryScope,
  normalizeMemoryScope,
  scopesEqualForRetire,
  stripMemoryEnvelope,
} from "./scope.ts";

/**
 * Hindsight summaries (observations) a Bot forgot. Hindsight cannot retire an observation on its
 * own (a PATCH on one returns 400), and invalidating the facts it was drawn from would also drop
 * what those facts truly say, so Nuko keeps the forgotten summary here and recall leaves it out.
 */
interface RetiredObservation {
  readonly bank: string;
  readonly text: string;
  readonly claimText: string;
  readonly claimHash: string;
  readonly scope: MemoryScope | undefined;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const byBank = new Map<string, Array<RetiredObservation>>();
const byBankClaimHash = new Map<string, Array<RetiredObservation>>();
let attachedSql: SqlClient.SqlClient | undefined;

const claim = (text: string) => stripMemoryEnvelope(stripRecallMetaSuffix(text));

const claimHashOf = (claimText: string): string =>
  NodeCrypto.createHash("sha256")
    .update(claimText.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim())
    .digest("hex");

const bankHashKey = (bank: string, hash: string) => `${bank}\0${hash}`;

const indexEntry = (entry: RetiredObservation): void => {
  let bankList = byBank.get(entry.bank);
  if (bankList === undefined) {
    bankList = [];
    byBank.set(entry.bank, bankList);
  }
  bankList.push(entry);

  const hashKey = bankHashKey(entry.bank, entry.claimHash);
  let hashList = byBankClaimHash.get(hashKey);
  if (hashList === undefined) {
    hashList = [];
    byBankClaimHash.set(hashKey, hashList);
  }
  hashList.push(entry);
};

const removeIndexedEntries = (bank: string, toRemove: ReadonlySet<RetiredObservation>): void => {
  const bankList = byBank.get(bank);
  if (bankList !== undefined) {
    const remaining = bankList.filter((item) => !toRemove.has(item));
    if (remaining.length === 0) byBank.delete(bank);
    else byBank.set(bank, remaining);
  }
  for (const item of toRemove) {
    const key = bankHashKey(bank, item.claimHash);
    const hashList = byBankClaimHash.get(key);
    if (hashList === undefined) continue;
    const remaining = hashList.filter((candidate) => !toRemove.has(candidate));
    if (remaining.length === 0) byBankClaimHash.delete(key);
    else byBankClaimHash.set(key, remaining);
  }
};

const makeObservation = (
  bank: string,
  text: string,
  scope: MemoryScope | undefined,
): RetiredObservation => {
  const claimText = claim(text);
  return {
    bank,
    text,
    claimText,
    claimHash: claimHashOf(claimText),
    scope,
  };
};

const sameClaim = (
  entry: RetiredObservation,
  bank: string,
  candidateClaimText: string,
  scope: MemoryScope | undefined,
) =>
  entry.bank === bank &&
  scopesEqualForRetire(entry.scope, scope) &&
  nearDuplicate(entry.claimText, candidateClaimText);

const parseScope = (json: string | null): MemoryScope | undefined => {
  if (json === null) return undefined;
  try {
    return normalizeMemoryScope(JSON.parse(json) as MemoryScope);
  } catch {
    return undefined;
  }
};

export const attachRetiredObservationStore = Effect.fn("RetiredObservations.attachStore")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_memory_retired_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank TEXT NOT NULL,
        observation_id TEXT NOT NULL,
        text TEXT NOT NULL,
        scope_json TEXT,
        reason TEXT NOT NULL,
        retired_at_ms INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_nuko_memory_retired_obs_bank
      ON nuko_memory_retired_observations (bank)
    `.pipe(Effect.ignore);
    const rows = yield* sql<{
      bank: string;
      text: string;
      scope_json: string | null;
    }>`SELECT bank, text, scope_json FROM nuko_memory_retired_observations`;
    attachedSql = sql;
    byBank.clear();
    byBankClaimHash.clear();
    for (const row of rows) {
      indexEntry(makeObservation(row.bank, row.text, parseScope(row.scope_json)));
    }
  },
);

/** Records a forgotten summary; recall in `bank` leaves out any observation that says the same. */
export const retireObservation = Effect.fn("RetiredObservations.retire")(function* (input: {
  readonly bank: string;
  readonly observationId: string;
  readonly text: string;
  readonly scope: MemoryScope | undefined;
  readonly reason: string;
  readonly at: number;
}) {
  const scope = normalizeMemoryScope(input.scope);
  if (attachedSql !== undefined) {
    const scopeJson = scope === undefined ? null : yield* encodeJson(scope);
    yield* attachedSql`
      INSERT INTO nuko_memory_retired_observations
        (bank, observation_id, text, scope_json, reason, retired_at_ms)
      VALUES (${input.bank}, ${input.observationId}, ${input.text},
        ${scopeJson}, ${input.reason}, ${input.at})
    `;
  }
  indexEntry(makeObservation(input.bank, input.text, scope));
});

export function isRetiredObservation(
  bank: string,
  text: string,
  scope: MemoryScope | undefined,
): boolean {
  const bankList = byBank.get(bank);
  if (bankList === undefined || bankList.length === 0) return false;
  const normalized = normalizeMemoryScope(scope);
  const candidateClaim = claim(text);
  const exactBucket = byBankClaimHash.get(bankHashKey(bank, claimHashOf(candidateClaim)));
  if (exactBucket !== undefined) {
    for (const entry of exactBucket) {
      if (scopesEqualForRetire(entry.scope, normalized)) return true;
    }
  }
  return bankList.some((entry) => sameClaim(entry, bank, candidateClaim, normalized));
}

/** A Bot saved the claim again, so its summary may come back. */
export const restoreRetiredObservations = Effect.fn("RetiredObservations.restore")(function* (
  bank: string,
  text: string,
  scope: MemoryScope | undefined,
) {
  const bankList = byBank.get(bank);
  if (bankList === undefined || bankList.length === 0) return;
  const normalized = normalizeMemoryScope(scope);
  const candidateClaim = claim(text);
  const restored = bankList.filter((entry) => sameClaim(entry, bank, candidateClaim, normalized));
  if (restored.length === 0) return;
  if (attachedSql !== undefined) {
    const sql = attachedSql;
    const rows = yield* sql<{
      id: number;
      text: string;
      scope_json: string | null;
    }>`SELECT id, text, scope_json FROM nuko_memory_retired_observations WHERE bank = ${bank}`;
    const ids = rows
      .filter((row) =>
        sameClaim(
          makeObservation(bank, row.text, parseScope(row.scope_json)),
          bank,
          candidateClaim,
          normalized,
        ),
      )
      .map((row) => row.id);
    if (ids.length > 0) {
      yield* sql`DELETE FROM nuko_memory_retired_observations WHERE ${sql.in("id", ids)}`;
    }
  }
  removeIndexedEntries(bank, new Set(restored));
});

export function resetRetiredObservationsForTest(): void {
  byBank.clear();
  byBankClaimHash.clear();
  attachedSql = undefined;
}
