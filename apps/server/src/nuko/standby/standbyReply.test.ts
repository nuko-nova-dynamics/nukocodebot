import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { checkStandbyReadiness } from "./readiness.ts";
import type { StandbySnapshot } from "./snapshot.ts";
import { generateStandbyReply, standbyReplyModel } from "./standbyReply.ts";

const codex = { instanceId: ProviderInstanceId.make("standby-codex"), model: "fixture-codex" };
const claude = { instanceId: ProviderInstanceId.make("standby-claude"), model: "fixture-claude" };
const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

function instance(model: ModelSelection, driver: ProviderDriverKind, toolFree: boolean) {
  const snapshot: ServerProvider = {
    instanceId: model.instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "1970-01-01T00:00:00Z",
    models: [{ slug: model.model, name: model.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId: model.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: model.instanceId },
    displayName: undefined,
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), { toolFree }),
  } satisfies ProviderInstance;
}

const copy: StandbySnapshot = {
  homeEnvironmentId: EnvironmentId.make("home"),
  botThreadId: ThreadId.make("bot"),
  name: "Standby test bot",
  botConfig: { enabled: true, muteChildren: false },
  archivedAt: null,
  chain: { chief: null, reportsTo: null, reports: [] },
  preferences: "",
  notes: [],
  watches: [],
  workers: [],
  routines: [],
  banks: {
    url: "http://127.0.0.1:1",
    own: "fixture-own",
    shared: "fixture-shared",
    archives: [],
    chiefOwnBanks: [],
  },
  modelSelection: {
    ...claude,
    instanceId: ProviderInstanceId.make("home-claude"),
    options: [{ id: "thinking", value: false }],
  },
  providerDriver: claudeDriver,
  summary: { text: "", cursor: null, coveredAt: null },
};

const instances = [instance(codex, codexDriver, false), instance(claude, claudeDriver, true)];
const registry = Layer.mock(ProviderInstanceRegistry)({
  listInstances: Effect.succeed(instances),
  getInstance: (id) => Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
});
const testFileSystem = FileSystem.layerNoop({
  exists: () => Effect.succeed(false),
  makeTempDirectoryScoped: () => Effect.succeed("/fixture-reply"),
});

const selected = { ...copy.modelSelection, instanceId: claude.instanceId };
const settings = (model: ModelSelection) =>
  ServerSettings.layerTest({
    textGenerationModelSelection: model,
    providerInstances: {
      [codex.instanceId]: { driver: codexDriver, config: {} },
      [claude.instanceId]: { driver: claudeDriver, config: {} },
    },
  });
const withGenerator = (
  generateStandbySummary: NonNullable<TextGeneration["Service"]["generateStandbySummary"]>,
) =>
  Effect.provide(
    Layer.mergeAll(
      registry,
      testFileSystem,
      Path.layer,
      settings(codex),
      Layer.mock(TextGeneration)({ generateStandbySummary }),
    ),
  );

it.effect("generates replies through the local instance for the bot’s model", () =>
  generateStandbyReply(copy, [], "Any update?").pipe(
    withGenerator(({ modelSelection }) => {
      assert.deepEqual(modelSelection, selected);
      return Effect.succeed({ summary: "Still open." });
    }),
    Effect.map(({ reply }) => assert.equal(reply, "Still open.")),
  ),
);

it.effect("keeps the configured tool-free selection when the bot uses a provider with tools", () =>
  standbyReplyModel({ ...copy, modelSelection: codex, providerDriver: codexDriver }).pipe(
    Effect.provide(Layer.mergeAll(registry, testFileSystem, settings(claude))),
    Effect.map((result) => {
      assert.equal(result.instanceId, claude.instanceId);
      assert.equal(result.model, claude.model);
    }),
  ),
);

it.effect("refuses readiness and replies when neither model can run without tools", () =>
  Effect.gen(function* () {
    const codexCopy = { ...copy, modelSelection: codex, providerDriver: codexDriver };
    const modelFailure = yield* Effect.flip(standbyReplyModel(codexCopy));
    const readinessFailure = yield* Effect.flip(checkStandbyReadiness(codexCopy));
    assert.equal(
      modelFailure.message,
      "Choose a text generation model in Settings on standby that can run without tools.",
    );
    assert.equal(readinessFailure.message, modelFailure.message);
  }).pipe(Effect.provide(Layer.mergeAll(registry, testFileSystem, settings(codex)))),
);

it.effect("reports auth, empty, and timeout reply failures cleanly", () =>
  Effect.gen(function* () {
    const auth = yield* generateStandbyReply(copy, [], "Any update?").pipe(
      withGenerator(() =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateStandbySummary",
            detail: "Claude CLI command failed: Not logged in · Please run /login (fixture-token)",
          }),
        ),
      ),
      Effect.flip,
    );
    assert.equal(auth.message, "Sign in to the selected text generation provider on this machine.");
    const empty = yield* generateStandbyReply(copy, [], "Any update?").pipe(
      withGenerator(() => Effect.succeed({ summary: " " })),
      Effect.flip,
    );
    assert.equal(empty.message, "The model returned an empty reply.");

    const pending = yield* generateStandbyReply(copy, [], "Any update?").pipe(
      withGenerator(() => Effect.never),
      Effect.flip,
      Effect.forkChild,
    );
    yield* SlowClock.adjust("45 seconds");
    assert.equal(
      (yield* Fiber.join(pending)).message,
      "The model took too long to generate the reply.",
    );
  }),
);
