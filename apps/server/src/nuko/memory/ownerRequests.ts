import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const REQUEST =
  /^(?:[\p{L}'’-]+ ){1,3}(?:wants|wanted|asks|asked|requests|requested|needs|needed|would like)\b/iu;
const REQUEST_LIFETIME_MS = 2 * 24 * 60 * 60_000;

export type RequestLabel = "once" | "lasting";

const labels = new Map<string, RequestLabel | "waiting">();
let attachedSql: SqlClient.SqlClient | undefined;

export const attachOwnerRequestStore = Effect.fn("OwnerRequests.attachStore")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_owner_requests (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      label TEXT NOT NULL
    )
  `;
  const rows = yield* sql<{ readonly id: string; readonly label: RequestLabel | "waiting" }>`
    SELECT id, label FROM nuko_owner_requests
  `;
  attachedSql = sql;
  labels.clear();
  for (const { id, label } of rows) labels.set(id, label);
});

export const noteShownRequest = Effect.fn("OwnerRequests.noteShown")(function* (
  id: string,
  text: string,
) {
  if (attachedSql === undefined || labels.has(id) || !REQUEST.test(text)) return;
  labels.set(id, "waiting");
  yield* attachedSql`
    INSERT OR IGNORE INTO nuko_owner_requests (id, text, label) VALUES (${id}, ${text}, 'waiting')
  `.pipe(Effect.ignore);
});

export const isOldRequest = (id: string, saidAtMs: number, nowMs: number): boolean =>
  labels.get(id) === "once" && nowMs - saidAtMs >= REQUEST_LIFETIME_MS;

export const waitingRequests = (sql: SqlClient.SqlClient, limit: number) =>
  sql<{ readonly id: string; readonly text: string }>`
    SELECT id, text FROM nuko_owner_requests WHERE label = 'waiting' ORDER BY rowid LIMIT ${limit}
  `;

export const labelRequest = Effect.fn("OwnerRequests.label")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  label: RequestLabel,
) {
  yield* sql`UPDATE nuko_owner_requests SET label = ${label} WHERE id = ${id}`;
  labels.set(id, label);
});
