import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { makeBotWakeBatch } from "./botWakeBatch.ts";

export const DAY_MS = 86_400_000;

export const chiefBot = (sql: SqlClient.SqlClient, named = false) =>
  sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND json_extract(payload_json, '$.botConfig.enabled') = 1
      AND (${named ? 0 : 1} OR json_extract(payload_json, '$.botConfig.chief') = 1)
    ORDER BY json_extract(payload_json, '$.botConfig.chief') = 1 DESC,
      json_extract(payload_json, '$.pinned') = 1 DESC, created_at ASC
    LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map(([row]) => (row === undefined ? null : ThreadId.make(row.thread_id))),
  );

export const ensureTold = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_rsi_loop_checks (
    subject TEXT PRIMARY KEY,
    told_at INTEGER NOT NULL
  )
`;

export const tellChief = Effect.fn("Nuko.tellChief")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly subject: string;
    readonly summary: string;
    readonly details: string;
    readonly nowMs: number;
    readonly everyMs: number;
    readonly outcome?: "failed" | "updated";
    readonly named?: true;
  },
) {
  yield* ensureTold(sql);
  const to = yield* chiefBot(sql, input.named);
  if (to === null) return false;
  const due = yield* sql<{ readonly subject: string }>`
    INSERT INTO nuko_rsi_loop_checks (subject, told_at) VALUES (${input.subject}, ${input.nowMs})
    ON CONFLICT (subject) DO UPDATE SET told_at = excluded.told_at
      WHERE told_at <= ${input.nowMs - input.everyMs}
    RETURNING subject
  `;
  if (due.length === 0) return false;
  yield* makeBotWakeBatch(sql).queue(
    to,
    {
      key: `rsi-loop:${input.subject}:${input.nowMs}`,
      text: `${input.summary}\n${input.details}`,
      notification: {
        source: { kind: "system" },
        outcome: input.outcome ?? "failed",
        summary: input.summary,
      },
    },
    input.nowMs,
  );
  return true;
});
