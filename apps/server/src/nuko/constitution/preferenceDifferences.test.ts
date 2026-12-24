import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { setNukoOwner } from "../owner.ts";
import { DAY_MS } from "../tellChief.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { reportPreferenceDifferences } from "./preferenceDifferences.ts";
import {
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "./store.ts";

const NOW = Date.UTC(2026, 11, 24, 15);

it.effect(
  "tells the chief only about a file that cannot be read or lines the prompt leaves out",
  () =>
    Effect.gen(function* () {
      setNukoOwner(TEST_OWNER);
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const files = new Map<string, string | null>();
      const store = createConstitutionStore({ readPreferences: (id) => files.get(id) ?? null });
      setConstitutionStoreForTest(store);
      const bot = Effect.fn("bot")(function* (
        title: string,
        approved: string | undefined,
        file: string | null,
      ) {
        const id = ThreadId.make(`bot:${title}`);
        const payload = `{"botConfig":{"enabled":true,"chief":${title === "Chief"}}}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json, provider_instance_id
        ) VALUES (${id}, 'project:demo', ${title}, 'opencode', 'full-access', 'default',
          '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${payload}, 'opencode')`;
        files.set(id, file);
        if (approved !== undefined) yield* store.attestPreferencesSnapshot(id, "", approved);
      });
      const told = sql<{ readonly text: string }>`
      SELECT text FROM nuko_bot_wakes ORDER BY queued_at, wake_key`;

      yield* bot("Chief", "- Tea at four.\n", "- Tea at four.\n");
      yield* bot("Orchard", "- Pick in May.\n", "- Pick in June.\n- Sell on Sundays.\n");
      yield* reportPreferenceDifferences(sql, NOW);
      assert.deepEqual(yield* told, []);

      yield* store.recordTombstone({ scope: "shared", text: "Use the blue template.", reason: "" });
      yield* bot(
        "Garden",
        "## No digging on Fridays\n- Water on Mondays.\n- Prune in March.\n",
        "## Dig on Fridays\n- Water on Thursdays.\n- Prune in March.\n- Buy soil.\n- Use the blue template.\n",
      );
      yield* bot("Kitchen", "- Send the menu at noon.\n", null);
      yield* bot("New", undefined, "- Feed the fish.\n- Use the blue template.\n");
      yield* bot("Locked", "", null);
      yield* reportPreferenceDifferences(sql, NOW);
      yield* reportPreferenceDifferences(sql, NOW + DAY_MS / 2);
      const [message, ...more] = yield* told;
      assert.lengthOf(more, 0);
      assert.include(message!.text, "4 Bots' prompts do not match their instructions file.");
      assert.include(message!.text, "- Garden: its file still has 1 line retired for all Bots");
      assert.include(message!.text, "- New: its file still has 1 line retired for all Bots");
      assert.include(message!.text, "- Kitchen: its file could not be read");
      assert.include(message!.text, "- Locked: its file could not be read");
      assert.notMatch(message!.text, /Water|Prune|Dig|dig|fish|soil|template|menu|Chief:|Orchard/u);

      yield* reportPreferenceDifferences(sql, NOW + DAY_MS);
      assert.lengthOf(yield* told, 2);
    }).pipe(
      Effect.ensuring(Effect.sync(() => resetConstitutionStoreForTest())),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);
