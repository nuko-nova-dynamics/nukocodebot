import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { holdsSecretValue } from "../memory/secrets.ts";

const NAME_MAX = 60;

export const usableOrderName = (name: string | undefined) => {
  const tidy = name?.trim();
  return tidy === undefined || tidy === "" || tidy.length > NAME_MAX || holdsSecretValue(tidy)
    ? undefined
    : tidy;
};

export const ensureOrderNames = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_order_names (
    bot_thread_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (bot_thread_id, order_id)
  )
`;

export const nameOrder = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  order: string,
  name: string,
) => sql`
  INSERT OR IGNORE INTO nuko_order_names (bot_thread_id, order_id, name)
  VALUES (${botThreadId}, ${order}, ${name})
`;

export const namedOrder = (sql: SqlClient.SqlClient, botThreadId: ThreadId, order: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM nuko_order_names WHERE bot_thread_id = ${botThreadId} AND order_id = ${order}
  `.pipe(Effect.map(([row]) => row?.name));

export const orderNamed = (sql: SqlClient.SqlClient, botThreadId: ThreadId, name: string) =>
  sql<{ readonly order_id: string }>`
    SELECT order_id FROM nuko_order_names
    WHERE bot_thread_id = ${botThreadId} AND name = ${name} COLLATE NOCASE
    ORDER BY rowid DESC LIMIT 1
  `.pipe(Effect.map(([row]) => row?.order_id));
