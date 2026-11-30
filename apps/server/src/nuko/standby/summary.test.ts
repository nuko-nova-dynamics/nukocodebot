import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ensureHandBackTables, importHandBack } from "./handBack.ts";
import { readChatBatch, rewriteStandbySummary, updateStandbySummary } from "./summary.ts";

const empty = { text: "", cursor: null, coveredAt: null };
const thread = ThreadId.make("bot");
const time = "2026-01-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("standby chat", (it) => {
  it.effect("includes each imported record in the next standby copy, even between home turns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({});
      yield* ensureHandBackTables(sql);
      const record = {
        handBackId: "outage",
        homeRevision: 3,
        standbyEnvironmentId: EnvironmentId.make("peer"),
        summary: "Ticket ACME-71 is waiting for a signature.",
        exchanges: [],
      };
      const prompts: string[] = [];
      const botModel = {
        instanceId: ProviderInstanceId.make("home-claude"),
        model: "fixture-model",
      };
      const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-codex" };
      const instance = {
        enabled: true,
        textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
          toolFree: true,
        }),
      } as ProviderInstance;
      const generator = Layer.mergeAll(
        ServerSettings.layerTest({
          textGenerationModelSelection: codexModel,
          providerInstances: {
            [codexModel.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
          },
        }),
        Layer.mock(ProviderInstanceRegistry)({
          getInstance: (id) => Effect.succeed(id === botModel.instanceId ? instance : undefined),
        }),
        Layer.mock(TextGeneration)({
          generateStandbySummary: ({ modelSelection, prompt }) => {
            assert.deepEqual(modelSelection, botModel);
            prompts.push(prompt);
            return Effect.succeed({ summary: "ACME-71 needs a signature." });
          },
        }),
      );
      yield* importHandBack(sql, thread, record);
      const first = yield* updateStandbySummary(thread, botModel, true, null).pipe(
        Effect.provide(generator),
      );
      yield* importHandBack(sql, thread, record);
      const next = yield* updateStandbySummary(thread, botModel, true, first).pipe(
        Effect.provide(generator),
      );
      assert.deepEqual(next, first);
      assert.include(prompts[0]!, record.summary);
      assert.lengthOf(prompts, 1);
      const refused = yield* updateStandbySummary(thread, codexModel, true, null).pipe(
        Effect.provide(generator),
        Effect.flip,
      );
      assert.equal(
        refused.message,
        "Choose a text generation model in Settings on home that can run without tools.",
      );
    }),
  );
  it.effect(
    "pages through a long message, then includes only settled chat and public notifications",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({});
        assert.deepEqual(yield* readChatBatch(thread, true, empty), {
          entries: [],
          cursor: null,
          coveredAt: null,
        });
        for (const ordinal of [1, 2, 3, 4]) {
          const id = "r" + ordinal;
          yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES(${id},${thread},${ordinal},'replay',${ordinal === 4 ? "running" : "completed"},${time},${ordinal === 4 ? null : time},'{}')`;
        }
        const text = "界".repeat(13_000);
        const messages = [
          ["a", 1, "user", { createdBy: "user", text }],
          ["b", 1, "assistant", { text: "Private progress" }],
          ["c", 1, "assistant", { text: "Final reply" }],
          ["d", 2, "user", { createdBy: "agent", text: "Private wake" }],
          ["e", 2, "assistant", { text: "Private output" }],
          ["f", 3, "user", { createdBy: "user", scheduledTaskId: "task", text: "Private routine" }],
          ["g", 3, "assistant", { text: "Private routine output" }],
          ["h", 4, "user", { createdBy: "user", text: "Unsettled chat" }],
        ] as const;
        for (const [id, r, role, payload] of messages) {
          yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
          VALUES(${id},${thread},${"r" + r},${role},0,${time},${time},${JSON.stringify(payload)})`;
        }
        const notification = JSON.stringify({
          toolName: "mcp__t3-code__send_to_user",
          output: { sentMessage: "Public alert" },
        });
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json,inline_work_output)
        VALUES('send',${thread},'r2',1,'dynamic_tool','completed',${time},${notification},1)`;
        const first = yield* readChatBatch(thread, true, empty);
        assert.deepEqual(first.entries, [{ speaker: "user", text: "界".repeat(12_000) }]);
        assert.equal(first.coveredAt, null);
        const later = yield* readChatBatch(thread, true, { ...empty, cursor: first.cursor });
        assert.deepEqual(later.entries, [
          { speaker: "user", text: "界".repeat(1_000) },
          { speaker: "bot", text: "Final reply" },
          { speaker: "bot", text: "Public alert" },
        ]);
        assert.equal(later.coveredAt, time);
        assert.deepEqual((yield* readChatBatch(thread, false, empty)).entries, [
          { speaker: "bot", text: "Final reply" },
          { speaker: "bot", text: "Public alert" },
        ]);
      }),
  );
});

it.effect(
  "keeps the prior summary and cursor on failure and refuses an unusable first summary",
  () =>
    Effect.gen(function* () {
      const previous = { text: "The ticket is open.", cursor: "1.0.0", coveredAt: time };
      const batch = {
        entries: [{ speaker: "user" as const, text: "Any update?" }],
        cursor: "2.0.0",
        coveredAt: time,
      };
      for (const [generate, message] of [
        [
          () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateStandbySummary",
                detail:
                  "Claude CLI command failed: Not logged in · Please run /login (fixture-token)",
              }),
            ),
          "Sign in to the selected text generation provider on this machine.",
        ],
        [
          () => Effect.succeed({ summary: "界".repeat(2_667) }),
          "The model returned a summary that was too long.",
        ],
        [() => Effect.succeed({ summary: " " }), "The model returned an empty summary."],
      ] as const) {
        assert.deepEqual(yield* rewriteStandbySummary(previous, batch, generate), previous);
        assert.equal(
          (yield* Effect.flip(rewriteStandbySummary(null, batch, generate))).message,
          message,
        );
      }
      const noGeneration = () => Effect.die("No new chat needs generation");
      assert.deepEqual(
        yield* rewriteStandbySummary(
          null,
          { entries: [], cursor: null, coveredAt: null },
          noGeneration,
        ),
        empty,
      );
      assert.equal(
        (yield* rewriteStandbySummary(previous, batch, () =>
          Effect.succeed({ summary: "Still open." }),
        )).cursor,
        batch.cursor,
      );
    }),
);
