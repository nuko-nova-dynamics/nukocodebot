import { compareNukoSidebarLayouts, NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/** One row: this server's copy of how the owner arranged the Bot roster. */
export const ensureSidebarLayoutTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_sidebar_layout (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    updated_at TEXT NOT NULL,
    layout_json TEXT NOT NULL
  )
`;

const LayoutJson = Schema.fromJsonString(NukoSidebarLayout);
const decodeLayout = Schema.decodeUnknownOption(LayoutJson);
const encodeLayout = Schema.encodeEffect(LayoutJson);

export const readSidebarLayout = Effect.fn("SidebarLayout.read")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly layout_json: string }>`
    SELECT layout_json FROM nuko_sidebar_layout WHERE id = 1
  `;
  const row = rows[0];
  // A copy an older or newer build wrote in a shape this one cannot read counts as none.
  return row === undefined ? null : Option.getOrNull(decodeLayout(row.layout_json));
});

/** Whether `next` replaces `current`, in the order every server and client agrees on. */
export function sidebarLayoutIsNewer(
  next: NukoSidebarLayout,
  current: NukoSidebarLayout | null,
): boolean {
  if (Number.isNaN(Date.parse(next.updatedAt))) return false;
  return current === null || compareNukoSidebarLayouts(next, current) > 0;
}

export const writeSidebarLayout = Effect.fn("SidebarLayout.write")(function* (
  sql: SqlClient.SqlClient,
  layout: NukoSidebarLayout,
) {
  const json = yield* encodeLayout(layout);
  yield* sql`
    INSERT INTO nuko_sidebar_layout (id, updated_at, layout_json)
    VALUES (1, ${layout.updatedAt}, ${json})
    ON CONFLICT (id) DO UPDATE SET
      updated_at = excluded.updated_at,
      layout_json = excluded.layout_json
  `;
});
