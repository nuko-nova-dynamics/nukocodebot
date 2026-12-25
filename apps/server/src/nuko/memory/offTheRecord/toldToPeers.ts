import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  asksInWordsWhereNoBotDecides,
  detectIncognitoDirective,
  isOffTheRecord,
} from "../controlRules.ts";
import { ownerMessageIsDecided } from "./decided.ts";
import { runsOfTheTurn } from "./turnRuns.ts";

const decodeIds = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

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
      readonly isBot: number;
      readonly turn: string;
    }>`
    SELECT m.message_id AS id, json_extract(m.payload_json, '$.text') AS text,
      ${ownerMessageIsDecided(sql, "m")} AS decided,
      json_extract(t.payload_json, '$.botConfig') IS NOT NULL AS "isBot",
      (SELECT json_group_array(asked.message_id) FROM orchestration_v2_projection_messages asked
        WHERE asked.role = 'user'
          AND asked.run_id IN ${runsOfTheTurn(sql, sql.literal("m.run_id"))}) AS turn
    FROM orchestration_v2_projection_messages m
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
    WHERE ${sql.in("m.message_id", messageIds)} AND m.role = 'user'
      AND json_extract(m.payload_json, '$.createdBy') = 'user'
  `;
    const told = yield* Effect.forEach(rows, (row) =>
      Effect.map(decodeIds(row.turn), (turn) => ({ ...row, turn })),
    );
    return new Map(
      told.map(({ id, text, decided, isBot, turn }) => [
        id,
        decided !== 1 ||
          [id, ...turn].some(isOffTheRecord) ||
          detectIncognitoDirective(text ?? "") ||
          (isBot !== 1 && asksInWordsWhereNoBotDecides(text ?? "")),
      ]),
    );
  },
  Effect.orElseSucceed(() => new Map<string, boolean>()),
);
