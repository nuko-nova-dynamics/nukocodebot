import type { NukoBoxSwitch, NukoBoxSwitchScope } from "@t3tools/contracts/nuko/boxes";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The instabox switch, per thread or project: while on, every launch and delegation from that
 * thread, or into that project, gets a box. A row with `enabled = 0` is an explicit off, which beats
 * a parent's or project's on.
 */
interface SwitchRow {
  readonly scope: NukoBoxSwitchScope;
  readonly scope_id: string;
  readonly enabled: number;
  readonly size: number;
  readonly set_by: string;
  readonly set_at: string;
}

/**
 * On a box: which box this server is, who owns it, how deep it is, and the switch of the thread
 * that launched its thread (its threads inherit it). The owner writes it before it launches here.
 */
export interface BoxSelf {
  readonly box_name: string;
  readonly owner_environment: string;
  readonly depth: number;
  /** vCPUs when the launching thread's switch was on, else null. */
  readonly switch_size: number | null;
  readonly set_at: string;
}

const initialized = new WeakSet<SqlClient.SqlClient>();

export const switchStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (initialized.has(sql)) return sql;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_box_switches (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      size INTEGER NOT NULL,
      set_by TEXT NOT NULL,
      set_at TEXT NOT NULL,
      PRIMARY KEY (scope, scope_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_box_self (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      box_name TEXT NOT NULL,
      owner_environment TEXT NOT NULL,
      depth INTEGER NOT NULL,
      switch_size INTEGER,
      set_at TEXT NOT NULL
    )
  `;
  initialized.add(sql);
  return sql;
});

const toSwitch = (row: SwitchRow): NukoBoxSwitch => ({
  scope: row.scope,
  id: row.scope_id,
  on: row.enabled === 1,
  size: row.size,
  setBy: row.set_by,
  setAt: row.set_at,
});

export const listSwitches = (sql: SqlClient.SqlClient) =>
  sql<SwitchRow>`SELECT * FROM nuko_box_switches ORDER BY set_at`.pipe(
    Effect.map((rows) => rows.map(toSwitch)),
  );

export const readSwitch = (sql: SqlClient.SqlClient, scope: NukoBoxSwitchScope, id: string) =>
  sql<SwitchRow>`SELECT * FROM nuko_box_switches WHERE scope = ${scope} AND scope_id = ${id}`.pipe(
    Effect.map((rows) => (rows[0] === undefined ? undefined : toSwitch(rows[0]))),
  );

export const writeSwitch = (
  sql: SqlClient.SqlClient,
  input: {
    readonly scope: NukoBoxSwitchScope;
    readonly id: string;
    readonly on: boolean;
    readonly size: number;
    readonly setBy: string;
    readonly setAt: string;
  },
) =>
  sql`
  INSERT INTO nuko_box_switches (scope, scope_id, enabled, size, set_by, set_at)
  VALUES (${input.scope}, ${input.id}, ${input.on ? 1 : 0}, ${input.size}, ${input.setBy}, ${input.setAt})
  ON CONFLICT (scope, scope_id) DO UPDATE SET enabled = excluded.enabled, size = excluded.size,
    set_by = excluded.set_by, set_at = excluded.set_at
`.pipe(Effect.asVoid);

export const readSelf = (sql: SqlClient.SqlClient) =>
  sql<BoxSelf>`SELECT box_name, owner_environment, depth, switch_size, set_at FROM nuko_box_self WHERE id = 1`.pipe(
    Effect.map((rows) => rows[0]),
  );

export const writeSelf = (sql: SqlClient.SqlClient, self: BoxSelf) =>
  sql`
  INSERT INTO nuko_box_self (id, box_name, owner_environment, depth, switch_size, set_at)
  VALUES (1, ${self.box_name}, ${self.owner_environment}, ${self.depth}, ${self.switch_size}, ${self.set_at})
  ON CONFLICT (id) DO UPDATE SET box_name = excluded.box_name,
    owner_environment = excluded.owner_environment, depth = excluded.depth,
    switch_size = excluded.switch_size, set_at = excluded.set_at
`.pipe(Effect.asVoid);

/** Where an effective switch came from, for `t3_box_switch status` and the menus. */
export type SwitchSource = "thread" | "parent" | "project" | "box";

export interface EffectiveSwitch {
  readonly on: boolean;
  readonly size: number;
  readonly from: SwitchSource | null;
}

const OFF: EffectiveSwitch = { on: false, size: 4, from: null };
const on = (size: number, from: SwitchSource): EffectiveSwitch => ({ on: true, size, from });
/** An explicit off, with where it is set (a child launched from it keeps it). */
const off = (size: number, from: SwitchSource): EffectiveSwitch => ({ on: false, size, from });
/** A subagent chain longer than this is not followed further. */
const MAX_ANCESTORS = 8;

/**
 * The switch that applies to `threadId`: its own row, then each parent's (a delegated child
 * inherits its parent's), then its project's, then, on a box, the switch its thread was launched
 * with. The first row found decides, so an explicit off stops an inherited on.
 */
export const effectiveSwitch = Effect.fn("Nuko.boxEffectiveSwitch")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string | undefined;
    readonly projectId: string | undefined;
    /** The parent thread of a delegated child, or null. */
    readonly parentOf: (threadId: string) => Effect.Effect<string | null>;
  },
) {
  let threadId = input.threadId;
  for (let step = 0; threadId !== undefined && step <= MAX_ANCESTORS; step++) {
    const row = yield* readSwitch(sql, "thread", threadId);
    if (row !== undefined) return (row.on ? on : off)(row.size, step === 0 ? "thread" : "parent");
    threadId = (yield* input.parentOf(threadId)) ?? undefined;
  }
  if (input.projectId !== undefined) {
    const row = yield* readSwitch(sql, "project", input.projectId);
    if (row !== undefined) return (row.on ? on : off)(row.size, "project");
  }
  const self = yield* readSelf(sql);
  if (self?.switch_size != null) return on(self.switch_size, "box");
  return OFF;
});
