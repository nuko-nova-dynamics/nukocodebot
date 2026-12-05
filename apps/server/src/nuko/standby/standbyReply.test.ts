import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { checkStandbyReadiness } from "./readiness.ts";
import { StandbySnapshot } from "./snapshot.ts";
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

it("keeps the home Bot setup identity out of Standby snapshot encoding", () => {
  const copiedConfig = { ...copy.botConfig, title: "Fixture role", muteChildren: true };
  const homeBotConfig = { ...copiedConfig, setupPromptId: MessageId.make("fixture-home-setup") };
  const homeSnapshot = { ...copy, botConfig: homeBotConfig };
  const toJson = Schema.fromJsonString(Schema.toCodecJson(StandbySnapshot));
  const encoded = Schema.encodeSync(toJson)(homeSnapshot);
  assert.deepStrictEqual(JSON.parse(encoded).botConfig, copiedConfig);
  assert.deepStrictEqual(
    Schema.decodeSync(toJson)(JSON.stringify(homeSnapshot)).botConfig,
    copiedConfig,
  );
  assert.strictEqual(homeBotConfig.setupPromptId, "fixture-home-setup");
});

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

it.effect(
  "passes bounded cached open work to the reply generator without presenting it as live",
  () =>
    Effect.gen(function* () {
      const running = {
        id: "fixture-item",
        title: 'Review "the sample"\nwith care',
        threadId: ThreadId.make("fixture-private-thread"),
        environmentId: EnvironmentId.make("fixture-private-environment"),
        machine: "Fixture private machine",
        state: "running" as const,
        stalled: true as const,
        startedAt: "2026-12-03T12:00:00.000Z",
        changedAt: "2026-12-03T12:10:00.000Z",
      };
      const openWork = [
        {
          ...running,
          id: "finished",
          title: "Closed the sample review",
          state: "ended" as const,
          outcome: "completed" as const,
          unreported: true as const,
          stalled: undefined,
        },
        running,
        ...Array.from({ length: 11 }, (_, index) => ({
          ...running,
          id: `extra-${index}`,
          title: `Extra task ${index}`,
          stalled: undefined,
        })),
        { ...running, id: "closed", state: "closed" as const, reason: "Fixture private reason" },
      ];
      const promptFor = (snapshot: StandbySnapshot) =>
        generateStandbyReply(snapshot, [], "What work is outstanding?").pipe(
          withGenerator(({ prompt }) => Effect.succeed({ summary: prompt })),
          Effect.map(({ reply }) => reply),
        );
      const prompt = yield* promptFor({
        ...copy,
        botConfig: { ...copy.botConfig!, openWork, openWorkHidden: 3 },
      });
      const ref = (prompt: string) =>
        JSON.parse(
          prompt
            .split("\n\n")
            .find((part) => part.startsWith("Reference data: "))!
            .slice(16),
        );
      const cached = ref(prompt).cachedOpenWork;
      assert.equal(cached?.copyTime, "unavailable");
      assert.lengthOf(cached.items, 12);
      assert.equal(cached.omitted, 4);
      assert.deepEqual(cached.items.slice(0, 2), [
        {
          title: "Closed the sample review",
          state: "ended",
          outcome: "completed",
          onYourList: true,
        },
        { title: 'Review "the sample" with care', state: "running", stalled: true },
      ]);
      for (const value of [
        "fixture-private-thread",
        "fixture-private-environment",
        "Fixture private machine",
        "Fixture private reason",
        running.changedAt,
      ]) {
        assert.notInclude(prompt, value);
      }
      assert.include(prompt, "You have no tools.");
      assert.include(prompt, "copy time is unavailable");
      assert.notInclude(prompt.split("Reference data: ")[0], "Review");
      const legacy = yield* promptFor(copy);
      assert.isUndefined(ref(legacy).cachedOpenWork);
      assert.include(legacy, "Missing copied work does not mean there is no outstanding work.");
    }),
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

it.effect("reports sign-in, empty and oversized reply failures in plain text", () =>
  Effect.gen(function* () {
    for (const [result, message] of [
      [
        Effect.fail(
          new TextGenerationError({
            operation: "generateStandbySummary",
            detail: "Claude CLI command failed: Not logged in · Please run /login (fixture-token)",
          }),
        ),
        "Sign in to the selected text generation provider on this machine.",
      ],
      [Effect.succeed({ summary: " " }), "The model returned an empty reply."],
      [
        Effect.succeed({ summary: "界".repeat(10_667) }),
        "The model returned a reply that was too long.",
      ],
    ] as const) {
      const failure = yield* generateStandbyReply(copy, [], "Any update?").pipe(
        withGenerator(() => result),
        Effect.flip,
      );
      assert.equal(failure.message, message);
    }
  }),
);

it.effect("reports a timed-out reply", () =>
  Effect.gen(function* () {
    const pending = yield* generateStandbyReply(copy, [], "Any update?").pipe(
      withGenerator(() => Effect.never),
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust("45 seconds");
    assert.equal(
      (yield* Fiber.join(pending)).message,
      "The model took too long to generate the reply.",
    );
  }),
);
