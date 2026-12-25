import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { detectIncognitoDirective, isOffTheRecord } from "../controlRules.ts";
import { ownerMessageIsDecided } from "./decided.ts";

export const offTheRecordForPeer = Effect.fn("Nuko.offTheRecordForPeer")(
  function* (
    sql: SqlClient.SqlClient | undefined,
    linkedCaller: boolean,
    messageIds: ReadonlyArray<MessageId>,
  ) {
    if (sql === undefined || !linkedCaller || messageIds.length === 0)
      return new Map<string, boolean>();
    const rows = yield* sql<{
      readonly id: string;
      readonly text: string | null;
      readonly decided: number;
    }>`
    SELECT m.message_id AS id, json_extract(m.payload_json, '$.text') AS text,
      ${ownerMessageIsDecided(sql, "m")} AS decided
    FROM orchestration_v2_projection_messages m
    WHERE ${sql.in("m.message_id", messageIds)} AND m.role = 'user'
      AND json_extract(m.payload_json, '$.createdBy') = 'user'
  `;
    return new Map(
      rows.map(({ id, text, decided }) => [
        id,
        decided !== 1 || isOffTheRecord(id) || detectIncognitoDirective(text ?? ""),
      ]),
    );
  },
  Effect.orElseSucceed(() => new Map<string, boolean>()),
);
