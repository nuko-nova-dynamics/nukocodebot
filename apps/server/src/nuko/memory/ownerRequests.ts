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
      text TEXT PRIMARY KEY,
      label TEXT NOT NULL
    )
  `;
  const rows = yield* sql<{ readonly text: string; readonly label: RequestLabel | "waiting" }>`
    SELECT text, label FROM nuko_owner_requests
  `;
  attachedSql = sql;
  labels.clear();
  for (const { text, label } of rows) labels.set(text, label);
});

export const noteShownRequests = Effect.fn("OwnerRequests.noteShown")(function* (
  shown: ReadonlyArray<string>,
) {
  const sql = attachedSql;
  if (sql === undefined) return;
  for (const text of shown) {
    if (labels.has(text) || !REQUEST.test(text)) continue;
    yield* sql`INSERT OR IGNORE INTO nuko_owner_requests (text, label) VALUES (${text}, 'waiting')`;
    if (!labels.has(text)) labels.set(text, "waiting");
  }
});

export const isOldRequest = (text: string, saidAtMs: number, nowMs: number): boolean =>
  labels.get(text) === "once" && nowMs - saidAtMs >= REQUEST_LIFETIME_MS;

export const waitingRequests = (sql: SqlClient.SqlClient, limit: number) =>
  sql<{ readonly text: string }>`
    SELECT text FROM nuko_owner_requests WHERE label = 'waiting' ORDER BY rowid LIMIT ${limit}
  `.pipe(Effect.map((rows) => rows.map(({ text }) => text)));

export const labelRequest = Effect.fn("OwnerRequests.label")(function* (
  sql: SqlClient.SqlClient,
  text: string,
  label: RequestLabel,
) {
  yield* sql`UPDATE nuko_owner_requests SET label = ${label} WHERE text = ${text}`;
  labels.set(text, label);
});
