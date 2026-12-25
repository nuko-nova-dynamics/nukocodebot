import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { type OnePasswordRun, whyUnreadable } from "../linkedCommandOp.ts";
import { setNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { checkPaging, tellPagingBroken } from "./pagingCheck.ts";
import { NukoBotSecretReader, SecretUnreadable } from "./secretReader.ts";

const NAME = "PAGING_WEBHOOK_URL";
const NO_VAULT = "this server's 1Password account can't see the vault Agent Secrets";

const wakes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly text: string }>`
    SELECT text FROM nuko_bot_wakes ORDER BY queued_at, wake_key`;
  return rows.map(({ text }) => text);
});

const run = <A, E>(
  secret: string,
  read: Effect.Effect<string, SecretUnreadable>,
  test: Effect.Effect<A, E, SqlClient.SqlClient | ServerSettings.ServerSettingsService>,
) =>
  Effect.gen(function* () {
    setNukoOwner(TEST_OWNER);
    yield* TestClock.setTime(Date.UTC(2026, 11, 23, 15));
    const sql = yield* SqlClient.SqlClient;
    yield* ensureBotWakeBatch(sql);
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json, provider_instance_id
      ) VALUES ('bot:chief', 'project:demo', 'Chief', 'opencode', 'full-access', 'default',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
        '{"botConfig":{"enabled":true,"chief":true}}', 'opencode')`;
    return yield* test;
  }).pipe(
    Effect.provideService(NukoBotSecretReader, () => read),
    Effect.provide(
      Layer.merge(
        SqlitePersistence.layerMemory,
        ServerSettings.layerTest({ nukoUrgentSidetoneSecret: secret }),
      ),
    ),
  );

const unreadable = Effect.fail(new SecretUnreadable({ why: NO_VAULT }));

it.effect("says nothing when the paging secret can be read, or none is set", () =>
  Effect.gen(function* () {
    const check = checkPaging().pipe(Effect.andThen(wakes));
    assert.deepEqual(yield* run(NAME, Effect.succeed("https://pager.test/hook"), check), []);
    assert.deepEqual(yield* run("", unreadable, check), []);
  }),
);

it.effect("tells the chief why the paging secret cannot be read", () =>
  run(
    NAME,
    unreadable,
    Effect.gen(function* () {
      yield* checkPaging();
      const [text, ...more] = yield* wakes;
      assert.include(text, `do not work on this server: ${NO_VAULT}.`);
      assert.lengthOf(more, 0);
    }),
  ),
);

it.effect("tells the chief once a day for one cause, and at once for another", () =>
  run(
    NAME,
    unreadable,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* checkPaging();
      yield* tellPagingBroken(sql, NO_VAULT);
      assert.lengthOf(yield* wakes, 1);
      yield* tellPagingBroken(sql, "Sidetone answered HTTP 404");
      assert.lengthOf(yield* wakes, 2);
      yield* SlowClock.adjust("1 day");
      yield* checkPaging();
      assert.lengthOf(yield* wakes, 3);
    }),
  ),
);

it.effect("names the cause without the value or 1Password's own words", () =>
  Effect.gen(function* () {
    const why = (result: Awaited<ReturnType<OnePasswordRun>>, token = "ops_test") =>
      Effect.promise((signal) =>
        whyUnreadable(
          { name: NAME, vault: "Agent Secrets" },
          { OP_SERVICE_ACCOUNT_TOKEN: token },
          signal,
          () => Promise.resolve(result),
        ),
      );
    const listed = (...names: ReadonlyArray<string>) =>
      ({ ok: true, stdout: JSON.stringify(names.map((name) => ({ id: "x", name }))) }) as const;
    const failed = (code: string | number, killed = false) =>
      ({ ok: false, code, killed }) as const;
    assert.strictEqual(yield* why(listed("Other")), NO_VAULT);
    assert.strictEqual(
      yield* why(listed("Agent Secrets")),
      `the vault Agent Secrets holds no usable secret named ${NAME}`,
    );
    assert.strictEqual(yield* why(listed(), ""), "this server has no 1Password token");
    assert.include(yield* why(failed("ENOENT")), "is not installed here");
    assert.include(yield* why(failed(1, true)), "did not answer in time");
    assert.include(yield* why(failed(1)), "did not accept this server's token");
  }),
);
