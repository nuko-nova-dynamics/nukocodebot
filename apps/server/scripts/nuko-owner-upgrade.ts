#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A command-line check run with node on a database copy.
/**
 * Upgrades a copy of a Nuko database to the owner-neutral names and checks the result, without
 * starting a server. Runs the same table setup each store runs at startup.
 *
 *   node apps/server/scripts/nuko-owner-upgrade.ts /scratch/statev2.sqlite
 *
 * Refuses a database under ~/.t3 or ~/.nuko: copy it to a scratch directory first.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { NUKO_HOME_DIRECTORY } from "@t3tools/shared/nuko/identity";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ensureBotChatTables } from "../src/nuko/botChat/store.ts";
import { ensureLifetimeTables } from "../src/nuko/boxes/lifetimeStore.ts";
import { ensureCheckBacksTable } from "../src/nuko/checkBacks/store.ts";
import { createHydratedRsiCompilerStore } from "../src/nuko/constitution/rsiCompiler.ts";
import { createHydratedConstitutionStore } from "../src/nuko/constitution/store.ts";
import { ensureOpenWorkTable } from "../src/nuko/openWork/openWorkStore.ts";
import { ensurePromisesTable } from "../src/nuko/promises/store.ts";
import { ensureRsiTables } from "../src/nuko/rsi/store.ts";

const target = process.argv[2];
if (target === undefined || !NodeFS.existsSync(target)) {
  console.error("Usage: node apps/server/scripts/nuko-owner-upgrade.ts <copy of statev2.sqlite>");
  process.exit(2);
}
const file = NodeFS.realpathSync(target);
const home = NodeOS.homedir();
for (const installed of [".t3", NUKO_HOME_DIRECTORY].map((dir) => NodePath.join(home, dir))) {
  const real = NodeFS.existsSync(installed) ? NodeFS.realpathSync(installed) : installed;
  if (file === real || file.startsWith(`${real}${NodePath.sep}`)) {
    console.error(`Refusing to change an installed database under ${real}. Copy it first.`);
    process.exit(2);
  }
}

/** Each table whose rows the upgrade must keep, by its name before and after. */
const TABLES: ReadonlyArray<readonly [before: string, after: string]> = [
  ["nuko_open_work", "nuko_open_work"],
  ["nuko_box_lifetime", "nuko_box_lifetime"],
  ["nuko_julio_promises", "nuko_owner_promises"],
  ["nuko_bot_questions", "nuko_bot_questions"],
  ["nuko_check_backs", "nuko_check_backs"],
  ["nuko_thread_reminders", "nuko_thread_reminders"],
  ["nuko_attested_rules", "nuko_attested_rules"],
  ["nuko_thread_rule_bundles", "nuko_thread_rule_bundles"],
  ["nuko_correction_events", "nuko_correction_events"],
  ["nuko_regression_cases", "nuko_regression_cases"],
  ["nuko_rsi_policy_versions", "nuko_rsi_policy_versions"],
];

/** A query that counts what still carries an old owner name; each must come back 0. */
const LEFTOVERS: ReadonlyArray<readonly [label: string, table: string, sql: string]> = [
  [
    "column nuko_open_work.by_julio",
    "nuko_open_work",
    "SELECT COUNT(*) FROM pragma_table_info('nuko_open_work') WHERE name = 'by_julio'",
  ],
  [
    "column nuko_box_lifetime.kept_by_julio",
    "nuko_box_lifetime",
    "SELECT COUNT(*) FROM pragma_table_info('nuko_box_lifetime') WHERE name = 'kept_by_julio'",
  ],
  [
    "table nuko_julio_promises",
    "sqlite_master",
    "SELECT COUNT(*) FROM sqlite_master WHERE name = 'nuko_julio_promises'",
  ],
  [
    "nuko_open_work.closed_by 'julio'",
    "nuko_open_work",
    "SELECT COUNT(*) FROM nuko_open_work WHERE closed_by = 'julio'",
  ],
  [
    "nuko_open_work.merge_grant_json grantedBy 'julio'",
    "nuko_open_work",
    "SELECT COUNT(*) FROM nuko_open_work WHERE json_valid(merge_grant_json) AND json_extract(merge_grant_json, '$.grantedBy') = 'julio'",
  ],
  [
    "nuko_thread_rule_bundles signed with 'julio'",
    "nuko_thread_rule_bundles",
    "SELECT COUNT(*) FROM nuko_thread_rule_bundles WHERE json_valid(bundle_json) AND (json_extract(bundle_json, '$.payload.taskGrant.grantedBy') = 'julio' OR EXISTS (SELECT 1 FROM json_each(bundle_json, '$.payload.rules') WHERE json_extract(value, '$.origin') = 'julio'))",
  ],
  [
    "nuko_box_lifetime.delete_reason 'julio'",
    "nuko_box_lifetime",
    "SELECT COUNT(*) FROM nuko_box_lifetime WHERE delete_reason = 'julio'",
  ],
  [
    "nuko_bot_questions.closed_by 'julio'",
    "nuko_bot_questions",
    "SELECT COUNT(*) FROM nuko_bot_questions WHERE closed_by = 'julio'",
  ],
  [
    "nuko_check_backs.set_by 'julio'",
    "nuko_check_backs",
    "SELECT COUNT(*) FROM nuko_check_backs WHERE set_by = 'julio'",
  ],
  [
    "nuko_thread_reminders.set_by 'julio'",
    "nuko_thread_reminders",
    "SELECT COUNT(*) FROM nuko_thread_reminders WHERE set_by = 'julio'",
  ],
  [
    "nuko_attested_rules.attestation 'julio_*'",
    "nuko_attested_rules",
    "SELECT COUNT(*) FROM nuko_attested_rules WHERE attestation LIKE 'julio%'",
  ],
  [
    "nuko_correction_events.category",
    "nuko_correction_events",
    "SELECT COUNT(*) FROM nuko_correction_events WHERE category = 'false_julio_rule_attribution'",
  ],
  [
    "nuko_regression_cases.expected_code",
    "nuko_regression_cases",
    "SELECT COUNT(*) FROM nuko_regression_cases WHERE expected_code = 'false_julio_rule_attribution'",
  ],
  [
    "nuko_rsi_policy_versions aboutJulioBudgetChars",
    "nuko_rsi_policy_versions",
    "SELECT COUNT(*) FROM nuko_rsi_policy_versions WHERE json_valid(policy_json) AND json_type(policy_json, '$.aboutJulioBudgetChars') IS NOT NULL",
  ],
];

const readOnly = (run: (db: NodeSqlite.DatabaseSync) => void) => {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    run(db);
  } finally {
    db.close();
  }
};
const hasTable = (db: NodeSqlite.DatabaseSync, name: string) =>
  name === "sqlite_master" ||
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;
const count = (db: NodeSqlite.DatabaseSync, sql: string) =>
  Number(Object.values(db.prepare(sql).get() as Record<string, unknown>)[0]);

const before = new Map<string, number>();
readOnly((db) => {
  for (const [name] of TABLES)
    if (hasTable(db, name)) before.set(name, count(db, `SELECT COUNT(*) FROM ${name}`));
});

const upgrade = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureOpenWorkTable(sql);
  yield* ensureLifetimeTables(sql);
  yield* ensurePromisesTable(sql);
  yield* ensureBotChatTables(sql);
  yield* ensureCheckBacksTable(sql);
  yield* createHydratedConstitutionStore({ sql });
  yield* createHydratedRsiCompilerStore(sql);
  yield* ensureRsiTables(sql);
});
await Effect.runPromise(
  upgrade.pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })), Effect.scoped),
);

let failed = false;
readOnly((db) => {
  for (const [name, renamed] of TABLES) {
    const was = before.get(name);
    if (was === undefined) continue;
    const now = count(db, `SELECT COUNT(*) FROM ${renamed}`);
    const ok = now === was;
    failed ||= !ok;
    console.log(`${ok ? "ok  " : "FAIL"} ${renamed}: ${was} rows before, ${now} after`);
  }
  for (const [label, table, sql] of LEFTOVERS) {
    if (!hasTable(db, table)) continue;
    const left = count(db, sql);
    failed ||= left !== 0;
    console.log(
      `${left === 0 ? "ok  " : "FAIL"} no ${label} left${left === 0 ? "" : ` (${left})`}`,
    );
  }
});
process.exit(failed ? 1 : 0);
