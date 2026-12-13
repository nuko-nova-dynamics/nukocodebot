// oxlint-disable-next-line effecttsgo/node-builtin-import -- Signs a bundle the way the previous version did.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ensureBotChatTables, listQuestions } from "./botChat/store.ts";
import { ensureLifetimeTables, readLifetime } from "./boxes/lifetimeStore.ts";
import { ensureCheckBacksTable, listBotCheckBacks } from "./checkBacks/store.ts";
import { createHydratedRsiCompilerStore } from "./constitution/rsiCompiler.ts";
import {
  type LineageBundlePayload,
  signLineageBundle,
  verifyLineageBundle,
} from "./constitution/lineage.ts";
import { createHydratedConstitutionStore } from "./constitution/store.ts";
import {
  ensureOpenWorkTable,
  makeOpenWorkStore,
  OPEN_WORK_BY_OWNER,
} from "./openWork/openWorkStore.ts";
import { ensurePromisesTable, listOpenPromises } from "./promises/store.ts";
import { buildHypothesisKey, hashChangePayload } from "./rsi/experimentLedger.ts";
import { ensureRsiTables, getActiveMemoryPolicy } from "./rsi/store.ts";
import { makeWorkerReplyStore, workerReplyKey } from "./workerReplyStore.ts";

// A database from before the owner setting, opened by this version: every row stays, and each
// value that named the owner after the first owner reads back under its owner name.

const tableExists = (sql: SqlClient.SqlClient, name: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}
  `.pipe(Effect.map((rows) => rows.length === 1));

it.effect("open work keeps who asked for it and who closed it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE nuko_open_work (
        id TEXT PRIMARY KEY,
        bot_thread_id TEXT NOT NULL,
        environment_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        run_id TEXT,
        title TEXT NOT NULL,
        machine TEXT,
        by_julio INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        outcome TEXT,
        close_reason TEXT,
        round INTEGER NOT NULL DEFAULT 1,
        started_at TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        ended_at TEXT,
        last_activity_at TEXT NOT NULL,
        unreported_woken INTEGER NOT NULL DEFAULT 0,
        stalled_woken INTEGER NOT NULL DEFAULT 0,
        escalated_at TEXT,
        closed_by TEXT,
        merge_grant_json TEXT,
        UNIQUE (bot_thread_id, environment_id, thread_id)
      )
    `;
    const at = "2026-11-20T10:00:00.000Z";
    yield* sql`
      INSERT INTO nuko_open_work (id, bot_thread_id, thread_id, title, by_julio, state,
        started_at, changed_at, last_activity_at, closed_by, merge_grant_json)
      VALUES ('w1', 'bot', 'worker', 'Build', 1, 'closed', ${at}, ${at}, ${at}, 'julio',
        ${JSON.stringify({
          grantedBy: "julio",
          originBotThreadId: "bot",
          originRunId: "run-1",
          grantedAtMs: 1,
          mergeWithheld: false,
          allowedBaseBranches: [],
        })})
    `;

    yield* ensureOpenWorkTable(sql);

    const row = yield* makeOpenWorkStore(sql).byKey("bot", "", "worker");
    assert.strictEqual(row?.by_owner, OPEN_WORK_BY_OWNER);
    assert.strictEqual(row?.closed_by, "owner");
    assert.strictEqual(JSON.parse(row?.merge_grant_json ?? "{}").grantedBy, "owner");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box the owner kept or deleted stays kept or deleted by the owner", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE nuko_box_lifetime (
        box_row_id TEXT PRIMARY KEY,
        watching INTEGER NOT NULL DEFAULT 1,
        tail_read INTEGER NOT NULL DEFAULT 0,
        last_read_at TEXT,
        thread_updated_at TEXT,
        turn_ended_at TEXT,
        settled_at TEXT,
        last_pr_check_at TEXT,
        held_reason TEXT,
        held_question_id TEXT,
        kept_by_julio INTEGER NOT NULL DEFAULT 0,
        delete_reason TEXT,
        archive_path TEXT,
        final_cost_usd REAL,
        last_error TEXT
      )
    `;
    yield* sql`INSERT INTO nuko_box_lifetime (box_row_id, kept_by_julio) VALUES ('kept', 1)`;
    yield* sql`
      INSERT INTO nuko_box_lifetime (box_row_id, delete_reason, archive_path)
      VALUES ('deleting', 'julio', '/archive/box')
    `;

    yield* ensureLifetimeTables(sql);

    assert.strictEqual((yield* readLifetime(sql, "kept")).kept_by_owner, 1);
    const deleting = yield* readLifetime(sql, "deleting");
    assert.strictEqual(deleting.delete_reason, "owner");
    assert.strictEqual(deleting.archive_path, "/archive/box");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the owner's promises move to the renamed table", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE nuko_julio_promises (
        id TEXT PRIMARY KEY,
        bot_thread_id TEXT NOT NULL,
        text TEXT NOT NULL,
        who TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        made_at TEXT NOT NULL,
        due TEXT,
        state TEXT NOT NULL DEFAULT 'open',
        done_at TEXT,
        done_note TEXT
      )
    `;
    yield* sql`
      INSERT INTO nuko_julio_promises (id, bot_thread_id, text, who, source, source_ref, made_at)
      VALUES ('p1', 'bot', 'Send the budget', 'Maria', 'chat', 'msg-1', '2026-11-20T10:00:00.000Z')
    `;

    // Several Bot turns can open the promises table at once on the first run after the upgrade.
    yield* Effect.all([ensurePromisesTable(sql), ensurePromisesTable(sql)], {
      concurrency: "unbounded",
    });
    yield* ensurePromisesTable(sql);

    const open = yield* listOpenPromises(sql);
    assert.deepStrictEqual(
      open.map(({ id, text, who }) => ({ id, text, who })),
      [{ id: "p1", text: "Send the budget", who: "Maria" }],
    );
    assert.isFalse(yield* tableExists(sql, "nuko_julio_promises"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a card the owner dismissed stays dismissed by the owner", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotChatTables(sql);
    yield* sql`
      INSERT INTO nuko_bot_questions
        (question_id, bot_thread_id, created_at, question, options_json, status, closed_by)
      VALUES ('q1', 'bot', '2026-11-20T10:00:00.000Z', 'Ship it?', '[]', 'closed', 'julio')
    `;

    yield* ensureBotChatTables(sql);

    const [card] = yield* listQuestions(sql, ThreadId.make("bot"));
    assert.strictEqual(card?.closed_by, "owner");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("check-backs and reminders the owner set stay set by the owner", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureCheckBacksTable(sql);
    const runAt = "2026-12-20T10:00:00.000Z";
    yield* sql`
      INSERT INTO nuko_check_backs
        (check_back_id, bot_thread_id, run_at, note, state, set_by, created_at, wake_id)
      VALUES ('cb1', 'bot', ${runAt}, 'Check CI', 'scheduled', 'julio', ${runAt}, 'wake-1')
    `;
    yield* sql`
      INSERT INTO nuko_thread_reminders
        (check_back_id, bot_thread_id, target_thread_id, run_at, note, state, set_by,
         created_at, wake_id)
      VALUES ('tr1', 'bot', 'worker', ${runAt}, 'Nudge', 'scheduled', 'julio', ${runAt}, 'wake-2')
    `;

    yield* ensureCheckBacksTable(sql);

    const listed = yield* listBotCheckBacks(sql, ThreadId.make("bot"));
    assert.deepStrictEqual(
      listed.map(({ checkBackId, setBy }) => [checkBackId, setBy]),
      [
        ["cb1", "owner"],
        ["tr1", "owner"],
      ],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("rules the owner attested keep their attestation under the owner's name", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE nuko_attested_rules (
        rule_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        bot_thread_id TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        attestation TEXT NOT NULL,
        tombstone_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )
    `;
    for (const [id, attestation] of [
      ["r1", "julio_card_update"],
      ["r2", "julio_preferences"],
      ["r3", "julio_tombstone"],
    ] as const) {
      yield* sql`
        INSERT INTO nuko_attested_rules
          (rule_id, scope, bot_thread_id, text, status, attestation, created_at_ms, updated_at_ms)
        VALUES (${id}, 'shared', NULL, ${`Rule ${id}`}, 'active', ${attestation}, 1, 1)
      `;
    }

    const store = yield* createHydratedConstitutionStore({ sql });

    const rows = yield* sql<{ readonly rule_id: string; readonly attestation: string }>`
      SELECT rule_id, attestation FROM nuko_attested_rules ORDER BY rule_id
    `;
    assert.deepStrictEqual(
      rows.map(({ attestation }) => attestation),
      ["owner_card_update", "owner_preferences", "owner_tombstone"],
    );
    assert.isTrue(store.isAttestedSharedRule("Rule r1"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("corrections and regression cases keep their false-attribution code", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createHydratedRsiCompilerStore(sql);
    yield* sql`
      INSERT INTO nuko_correction_events
        (id, bot_thread_id, rule_key, summary, category, created_at_ms)
      VALUES ('e1', 'bot', 'no-false-rules', 'Said the owner made a rule', 'false_julio_rule_attribution', 1)
    `;
    yield* sql`
      INSERT INTO nuko_regression_cases
        (id, bot_thread_id, rule_key, surface, expected_code, bad_example, owner_message, created_at_ms)
      VALUES ('c1', 'bot', 'no-false-rules', 'bot_message', 'false_julio_rule_attribution',
        'The owner told me to', NULL, 1)
    `;

    const store = yield* createHydratedRsiCompilerStore(sql);

    assert.deepStrictEqual(
      store.listRegressionCases().map(({ expectedCode }) => expectedCode),
      ["false_owner_rule_attribution"],
    );
    const events = yield* sql<{ readonly category: string }>`
      SELECT category FROM nuko_correction_events
    `;
    assert.deepStrictEqual(
      events.map(({ category }) => category),
      ["false_owner_rule_attribution"],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a memory policy keeps the owner's profile budget", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureRsiTables(sql);
    yield* sql`
      INSERT INTO nuko_rsi_policy_versions
        (id, bot_thread_id, policy_kind, version, policy_json, improvement_id, reason, active, created_at)
      VALUES ('pol-1', 'bot', 'memory', 1, '{"aboutJulioBudgetChars":420}', NULL, 'tuned', 1,
        '2026-11-20T10:00:00.000Z')
    `;

    yield* ensureRsiTables(sql);

    const active = yield* getActiveMemoryPolicy(sql, ThreadId.make("bot"));
    assert.strictEqual(active.policy.aboutOwnerBudgetChars, 420);
    const [row] = yield* sql<{ readonly policy_json: string }>`
      SELECT policy_json FROM nuko_rsi_policy_versions
    `;
    assert.deepStrictEqual(JSON.parse(row!.policy_json), { aboutOwnerBudgetChars: 420 });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a rule bundle signed before the owner setting is re-signed and still verifies", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* createHydratedConstitutionStore({ sql });
    const [{ secret_hex } = { secret_hex: "" }] = yield* sql<{ readonly secret_hex: string }>`
      SELECT secret_hex FROM nuko_constitution_keys
    `;
    const key = Buffer.from(secret_hex, "hex");
    const payload: LineageBundlePayload = {
      version: 1,
      rootBotThreadId: ThreadId.make("bot"),
      rootBotName: "Nico",
      parentThreadId: ThreadId.make("bot"),
      hop: 1,
      rules: [{ id: "rule-1", scope: "bot", origin: "owner", text: "Never deploy on Fridays." }],
      tombstones: [],
    };
    // The previous version signed the same payload with the owner named "julio".
    const legacyBody = JSON.stringify(signLineageBundle(payload, key).payload).replaceAll(
      '"owner"',
      '"julio"',
    );
    const legacy = {
      payload: JSON.parse(legacyBody),
      signature: NodeCrypto.createHmac("sha256", key).update(legacyBody).digest("hex"),
    };
    yield* sql`
      INSERT INTO nuko_thread_rule_bundles
        (thread_id, root_bot_thread_id, parent_thread_id, hop, bundle_json, created_at_ms)
      VALUES ('worker', 'bot', 'bot', 1, ${JSON.stringify(legacy)}, 1)
    `;

    const store = yield* createHydratedConstitutionStore({ sql });

    assert.isNotNull(store.getVerifiedThreadBundle(ThreadId.make("worker")));
    const [row] = yield* sql<{ readonly bundle_json: string }>`
      SELECT bundle_json FROM nuko_thread_rule_bundles
    `;
    const stored = JSON.parse(row!.bundle_json);
    assert.isTrue(verifyLineageBundle(stored, key).valid);
    assert.deepStrictEqual(
      stored.payload.rules.map(({ origin }: { readonly origin: string }) => origin),
      ["owner"],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("a rejected profile-budget change still matches the ledger entry saved before the rename", () => {
  const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
  // The previous version hashed the budget under its old key name.
  assert.strictEqual(
    hashChangePayload({ aboutOwnerBudgetChars: 500 }, { aboutOwnerBudgetChars: 800 }),
    sha256('{"aboutJulioBudgetChars":500}'),
  );
  assert.strictEqual(
    buildHypothesisKey({
      domain: "memory",
      targetArtifact: "policy:memory",
      title: "Trim the profile",
      changePayload: { aboutOwnerBudgetChars: 500 },
      baselinePolicy: { aboutOwnerBudgetChars: 800 },
    }),
    `memory:policy:memory:${sha256("memory|policy:memory|keys:aboutJulioBudgetChars").slice(0, 16)}`,
  );
  // A proposal saved before the rename that leaves the budget alone changes only its other keys.
  const baseline = { aboutOwnerBudgetChars: 800, maxLines: 12 };
  assert.strictEqual(
    hashChangePayload({ aboutJulioBudgetChars: 800, maxLines: 9 }, baseline),
    hashChangePayload({ aboutOwnerBudgetChars: 800, maxLines: 9 }, baseline),
  );
  assert.strictEqual(
    hashChangePayload({ aboutJulioBudgetChars: 800, maxLines: 9 }, baseline),
    sha256('{"maxLines":9}'),
  );
});

it.layer(NodeServices.layer)("worker reply state file", (it) => {
  it.effect("reads a pending reply the owner's message started as the owner's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-worker-replies-" });
      const target = {
        botThreadId: ThreadId.make("bot"),
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("worker"),
      };
      yield* fs.writeFileString(
        path.join(dir, "worker-replies.json"),
        JSON.stringify({
          [workerReplyKey(target)]: {
            ...target,
            observedOrdinal: 3,
            deliveredAt: 0,
            ended: false,
            pending: {
              runId: RunId.make("run-1"),
              ordinal: 3,
              completedAt: "2026-11-20T10:00:00.000Z",
              origin: "julio",
              summary: "Done.",
            },
          },
        }),
      );

      const store = yield* makeWorkerReplyStore(dir);

      assert.strictEqual(store.get(workerReplyKey(target))?.pending?.origin, "owner");
    }).pipe(Effect.scoped),
  );
});
