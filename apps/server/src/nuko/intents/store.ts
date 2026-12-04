import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const MAX_ARMED_INTENTS_PER_BOT = 20;
export const INTENT_MAX_TRIGGERS = 6;
export const INTENT_DEFAULT_MAX_FIRES = 3;
export const INTENT_MAX_FIRES_LIMIT = 10;
export const INTENT_DEFAULT_COOLDOWN_SECONDS = 86_400; // 24h
export const INTENT_MIN_COOLDOWN_SECONDS = 60;
export const INTENT_MAX_COOLDOWN_SECONDS = 30 * 86_400;
export const INTENT_DEFAULT_TTL_DAYS = 90;
export const INTENT_MIN_TTL_DAYS = 1;
export const INTENT_MAX_TTL_DAYS = 90;

export type IntentState = "armed" | "fired" | "done" | "cancelled" | "expired";

export interface StandingIntentRecord {
  readonly intentId: string;
  readonly botThreadId: ThreadId;
  readonly triggers: ReadonlyArray<string>;
  readonly actionNote: string;
  readonly state: IntentState;
  readonly setBy: "julio" | "bot";
  readonly fireCount: number;
  readonly maxFires: number;
  readonly cooldownSeconds: number;
  readonly lastFiredAt: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

interface IntentRow {
  readonly intent_id: string;
  readonly bot_thread_id: string;
  readonly trigger_terms_json: string;
  readonly action_note: string;
  readonly state: string;
  readonly set_by: string;
  readonly fire_count: number;
  readonly max_fires: number;
  readonly cooldown_seconds: number;
  readonly last_fired_at: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  readonly updated_at: string;
}

const TriggersJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeTriggersJson = Schema.decodeSync(TriggersJson);
const encodeTriggers = Schema.encodeSync(TriggersJson);

const decodeTriggers = (json: string): ReadonlyArray<string> => {
  try {
    return decodeTriggersJson(json).filter((item) => item.trim() !== "");
  } catch {
    return [];
  }
};

const fromRow = (row: IntentRow): StandingIntentRecord => ({
  intentId: row.intent_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  triggers: decodeTriggers(row.trigger_terms_json),
  actionNote: row.action_note,
  state:
    row.state === "fired" ||
    row.state === "done" ||
    row.state === "cancelled" ||
    row.state === "expired"
      ? row.state
      : "armed",
  setBy: row.set_by === "julio" ? "julio" : "bot",
  fireCount: row.fire_count,
  maxFires: row.max_fires,
  cooldownSeconds: row.cooldown_seconds,
  lastFiredAt: row.last_fired_at,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  updatedAt: row.updated_at,
});

export const ensureIntentsTable = Effect.fn("NukoIntents.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standing_intents (
      intent_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      trigger_terms_json TEXT NOT NULL,
      action_note TEXT NOT NULL,
      state TEXT NOT NULL,
      set_by TEXT NOT NULL,
      fire_count INTEGER NOT NULL DEFAULT 0,
      max_fires INTEGER NOT NULL DEFAULT 3,
      cooldown_seconds INTEGER NOT NULL DEFAULT 86400,
      last_fired_at TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_standing_intents_bot_state_idx
    ON nuko_standing_intents (bot_thread_id, state, expires_at)
  `;
});

export const expireStaleIntents = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  nowIso: string,
) => sql`
  UPDATE nuko_standing_intents
  SET state = 'expired', updated_at = ${nowIso}
  WHERE bot_thread_id = ${botThreadId}
    AND state = 'armed'
    AND expires_at <= ${nowIso}
`;

export const insertIntentIfUnderCap = (
  sql: SqlClient.SqlClient,
  input: {
    readonly intentId: string;
    readonly botThreadId: ThreadId;
    readonly triggers: ReadonlyArray<string>;
    readonly actionNote: string;
    readonly setBy: "julio" | "bot";
    readonly maxFires: number;
    readonly cooldownSeconds: number;
    readonly createdAt: string;
    readonly expiresAt: string;
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* expireStaleIntents(sql, input.botThreadId, input.createdAt);
      const [row] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM nuko_standing_intents
        WHERE bot_thread_id = ${input.botThreadId} AND state = 'armed'
      `;
      if ((row?.count ?? 0) >= MAX_ARMED_INTENTS_PER_BOT) return false;
      yield* sql`
        INSERT INTO nuko_standing_intents (
          intent_id, bot_thread_id, trigger_terms_json, action_note,
          state, set_by, fire_count, max_fires, cooldown_seconds,
          last_fired_at, created_at, expires_at, updated_at
        ) VALUES (
          ${input.intentId},
          ${input.botThreadId},
          ${encodeTriggers(input.triggers)},
          ${input.actionNote},
          'armed',
          ${input.setBy},
          0,
          ${input.maxFires},
          ${input.cooldownSeconds},
          NULL,
          ${input.createdAt},
          ${input.expiresAt},
          ${input.createdAt}
        )
      `;
      return true;
    }),
  );

export const listBotIntents = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeSettled: boolean,
) =>
  (includeSettled
    ? sql<IntentRow>`
        SELECT * FROM nuko_standing_intents
        WHERE bot_thread_id = ${botThreadId}
        ORDER BY updated_at DESC LIMIT 40
      `
    : sql<IntentRow>`
        SELECT * FROM nuko_standing_intents
        WHERE bot_thread_id = ${botThreadId} AND state = 'armed'
        ORDER BY created_at ASC
      `
  ).pipe(Effect.map((rows) => rows.map(fromRow)));

export const findBotIntent = (sql: SqlClient.SqlClient, botThreadId: ThreadId, intentId: string) =>
  sql<IntentRow>`
    SELECT * FROM nuko_standing_intents
    WHERE bot_thread_id = ${botThreadId} AND intent_id = ${intentId}
    LIMIT 1
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : fromRow(rows[0]))));

export const transitionIntentState = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  intentId: string,
  nextState: "done" | "cancelled",
  atIso: string,
) =>
  sql<{ readonly intent_id: string }>`
    UPDATE nuko_standing_intents
    SET state = ${nextState}, updated_at = ${atIso}
    WHERE bot_thread_id = ${botThreadId}
      AND intent_id = ${intentId}
      AND state IN ('armed', 'fired')
    RETURNING intent_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const recordIntentFire = (
  sql: SqlClient.SqlClient,
  intentId: string,
  atIso: string,
  maxFires: number,
) =>
  sql<{ readonly intent_id: string; readonly fire_count: number }>`
    UPDATE nuko_standing_intents
    SET
      fire_count = fire_count + 1,
      last_fired_at = ${atIso},
      state = CASE WHEN fire_count + 1 >= ${maxFires} THEN 'fired' ELSE 'armed' END,
      updated_at = ${atIso}
    WHERE intent_id = ${intentId}
      AND state = 'armed'
      AND fire_count < ${maxFires}
    RETURNING intent_id, fire_count
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : rows[0].fire_count - 1)));

export const revertIntentFire = (
  sql: SqlClient.SqlClient,
  intentId: string,
  committedAtIso: string,
  previousFireCount: number,
  previousLastFiredAt: string | null,
  previousUpdatedAt: string,
) =>
  sql<{ readonly intent_id: string }>`
    UPDATE nuko_standing_intents
    SET
      fire_count = ${previousFireCount},
      last_fired_at = ${previousLastFiredAt},
      state = 'armed',
      updated_at = ${previousUpdatedAt}
    WHERE intent_id = ${intentId}
      AND state IN ('armed', 'fired')
      AND fire_count = ${previousFireCount + 1}
      AND last_fired_at = ${committedAtIso}
    RETURNING intent_id
  `.pipe(Effect.map((rows) => rows.length > 0));
