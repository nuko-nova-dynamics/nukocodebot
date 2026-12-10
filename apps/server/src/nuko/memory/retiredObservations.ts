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
  readonly scope: MemoryScope | undefined;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const entries: Array<RetiredObservation> = [];
let attachedSql: SqlClient.SqlClient | undefined;

const claim = (text: string) => stripMemoryEnvelope(stripRecallMetaSuffix(text));

const sameClaim = (
  entry: RetiredObservation,
  bank: string,
  text: string,
  scope: MemoryScope | undefined,
) =>
  entry.bank === bank &&
  scopesEqualForRetire(entry.scope, scope) &&
  nearDuplicate(claim(entry.text), claim(text));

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
    const rows = yield* sql<{
      bank: string;
      text: string;
      scope_json: string | null;
    }>`SELECT bank, text, scope_json FROM nuko_memory_retired_observations`;
    attachedSql = sql;
    entries.length = 0;
    for (const row of rows) {
      entries.push({ bank: row.bank, text: row.text, scope: parseScope(row.scope_json) });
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
  entries.push({ bank: input.bank, text: input.text, scope });
});

export function isRetiredObservation(
  bank: string,
  text: string,
  scope: MemoryScope | undefined,
): boolean {
  const normalized = normalizeMemoryScope(scope);
  return entries.some((entry) => sameClaim(entry, bank, text, normalized));
}

/** A Bot saved the claim again, so its summary may come back. */
export const restoreRetiredObservations = Effect.fn("RetiredObservations.restore")(function* (
  bank: string,
  text: string,
  scope: MemoryScope | undefined,
) {
  const normalized = normalizeMemoryScope(scope);
  const restored = entries.filter((entry) => sameClaim(entry, bank, text, normalized));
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
          { bank, text: row.text, scope: parseScope(row.scope_json) },
          bank,
          text,
          normalized,
        ),
      )
      .map((row) => row.id);
    if (ids.length > 0) {
      yield* sql`DELETE FROM nuko_memory_retired_observations WHERE ${sql.in("id", ids)}`;
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (restored.includes(entries[i]!)) entries.splice(i, 1);
  }
});

export function resetRetiredObservationsForTest(): void {
  entries.length = 0;
  attachedSql = undefined;
}
