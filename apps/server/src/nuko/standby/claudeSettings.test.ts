import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import { memoryFolderName } from "../../bots/BotService.ts";
import { ServerConfig } from "../../config.ts";
import {
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../../provider/ClaudeModelCatalog.testFixtures.ts";
import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import { readBotCopyFiles } from "./botFiles.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const testLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "nuko-standby-claude-",
}).pipe(Layer.provideMerge(NodeServices.layer));

it.live("passes standby sign-in and API settings by file with tools disabled", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const home = path.join(root, ".claude");
    yield* fs.makeDirectory(home);
    const env = {
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
      ANTHROPIC_AUTH_TOKEN: "fixture-private-token",
      ANTHROPIC_API_KEY: "fixture-private-key",
      ANTHROPIC_CUSTOM_HEADERS: "X-Tenant: fixture",
    };
    yield* fs.writeFileString(
      path.join(home, "settings.json"),
      JSON.stringify({
        env: { ...env, CLAUDE_CODE_PLUGIN_DIRS: "/plugins", ANTHROPIC_MODEL: "other-model" },
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "never-run" }] }] },
        permissions: { allow: ["Bash(*)"] },
        mcpServers: { example: { command: "never-run" } },
        enabledPlugins: { "example@marketplace": true },
        outputStyle: "unexpected",
        apiKeyHelper: "never-run",
      }),
    );
    const fixture = yield* path.fromFileUrl(
      new URL("../../textGeneration/testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixture);
    const settingsLog = path.join(root, "captured-settings.json");
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const binaryPath = writeFakeCli({ directory: root, name: "claude", platform, source });
    const generator = yield* makeClaudeTextGeneration(
      decodeClaudeSettings({
        binaryPath,
        launchArgs: `--settings '{"permissions":'`,
      }),
      {
        PATH: hostEnv.PATH,
        T3_FAKE_CLAUDE_OUTPUT: JSON.stringify({ structured_output: { summary: "It worked." } }),
        T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: "--setting-sources  --disable-slash-commands",
        T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: "fixture-private",
        T3_FAKE_CLAUDE_SETTINGS_LOG: settingsLog,
      },
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    const result = yield* generator.generateStandbySummary!({
      cwd: root,
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
      },
      prompt: "Summarize this exchange.",
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, root));
    expect(result.summary).toBe("It worked.");
    expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
      env,
      disableAllHooks: true,
      switchModelsOnFlag: false,
      fallbackModel: [],
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("copies bot memory files and refuses a symlink escaping the bot folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped();
    const bot = ThreadId.make("home/bot");
    const folder = path.join(base, "bots", memoryFolderName(bot));
    const notes = path.join(folder, "notes");
    yield* fs.makeDirectory(notes, { recursive: true });
    yield* fs.writeFileString(path.join(folder, "preferences.md"), "Use short replies.");
    yield* fs.writeFileString(path.join(notes, "plans.md"), "New plan");
    yield* fs.writeFileString(path.join(notes, "unrelated.json"), "Other data");
    const exported = yield* readBotCopyFiles(base, bot);
    assert.equal(exported.preferences, "Use short replies.");
    assert.deepEqual(
      exported.notes.map((note) => [note.slug, note.body]),
      [["plans", "New plan"]],
    );
    yield* fs.remove(path.join(notes, "plans.md"));
    assert.deepEqual((yield* readBotCopyFiles(base, bot)).notes, []);
    const outside = path.join(base, "outside.txt");
    yield* fs.writeFileString(outside, "Unrelated file");
    yield* fs.symlink(outside, path.join(notes, "plans.md"));
    assert.equal((yield* Effect.flip(readBotCopyFiles(base, bot))).reason, "io");
  }).pipe(Effect.provide(NodeServices.layer)),
);
