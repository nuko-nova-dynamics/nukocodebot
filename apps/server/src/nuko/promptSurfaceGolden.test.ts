// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads and regenerates a committed text fixture.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RSI_BEHAVIOR_POLICY, type RsiBehaviorPolicy } from "@t3tools/contracts/nuko/rsi";
import type { NukoOwner } from "@t3tools/contracts/settings";
import {
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpServer from "effect/ai/McpServer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { BotService } from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { OrchestratorMcpService } from "../mcp/OrchestratorMcpService.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { CheckBackService } from "./checkBacks/CheckBackService.ts";
import type {
  LineageBundlePayload,
  LineageRuleEntry,
  LineageTombstoneEntry,
} from "./constitution/lineage.ts";
import type { ConstitutionStore } from "./constitution/store.ts";
import { NukoMaintenanceToolkit, nukoMaintenanceHandlers } from "./maintenanceStatus.ts";
import { BotHistorySearchService } from "./memory/HistorySearchService.ts";
import { offTheRecordHandlers } from "./memory/offTheRecord/handler.ts";
import { OffTheRecordToolkit } from "./memory/offTheRecord/tool.ts";
import { registerBotMemoryTools } from "./memory/register.ts";
import { OpenWork } from "./openWork/OpenWorkService.ts";
import { hasOwnerTokens, ownerWords, setNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";
import * as NukoRoutineTools from "./routines/mcp.ts";
import { RoutineService } from "./routines/RoutineService.ts";
import { renderActiveBehaviorRulesText } from "./rsi/behaviorCurator.ts";
import { RsiService } from "./rsi/RsiService.ts";
import { nukoCodexRuleEntries, nukoWithSessionRules } from "./sessionRules.ts";
import * as NukoThreadMove from "./threadProjectMove/mcp.ts";
import { WatcherService } from "./watchers/WatcherService.ts";

// What a Bot's provider receives from Nuko: assembled session rules per thread kind and every Nuko
// tool as McpHttpServer registers it. The test owner's render must match byte for byte.
// Regenerate only on purpose:
// NUKO_UPDATE_PROMPT_GOLDEN=1 vp test run <this file>.
const GOLDEN_URL = new URL("./fixtures/promptSurface.golden.txt", import.meta.url);

const BOT_ID = ThreadId.make("bot-golden");
const WORKER_ID = ThreadId.make("worker-golden");
const FORK_ID = ThreadId.make("fork-golden");
const botConfig = { enabled: true, muteChildren: false } as const;
const topLevel = (id: ThreadId) =>
  ({ rootThreadId: id, parentThreadId: null, relationshipToParent: null }) as const;
const botThread = { id: BOT_ID, botConfig, lineage: topLevel(BOT_ID), forkedFrom: null };
const forkThread = {
  id: FORK_ID,
  botConfig: null,
  lineage: topLevel(FORK_ID),
  forkedFrom: { type: "run", threadId: BOT_ID },
} as unknown as typeof botThread;
const workerThread = {
  id: WORKER_ID,
  botConfig: null,
  lineage: { rootThreadId: BOT_ID, parentThreadId: BOT_ID, relationshipToParent: "subagent" },
  forkedFrom: null,
} as unknown as typeof botThread;
const findThread = (threadId: ThreadId) => Effect.succeed(threadId === BOT_ID ? botThread : null);

const sharedRules: ReadonlyArray<LineageRuleEntry> = [
  { id: "rule-1", scope: "shared", origin: "owner", text: "Give every time in Eastern time." },
];
const tombstones: ReadonlyArray<LineageTombstoneEntry> = [
  { id: "tomb-1", text: "Enforce a 200K token cap.", reason: "Retired by the owner." },
];
const bundle: LineageBundlePayload = {
  version: 1,
  rootBotThreadId: BOT_ID,
  rootBotName: "Nico",
  parentThreadId: BOT_ID,
  hop: 1,
  rules: sharedRules,
  tombstones,
};
// Only what session assembly reads; nothing else is called.
const constitution = {
  pinUnrecordedPreferences: () => Effect.void,
  readPreferenceLines: (id: ThreadId) =>
    id === BOT_ID
      ? [
          { text: "- Keep replies short.", byOwner: true },
          { text: "- Heavy compute goes to instabox.", byOwner: false },
        ]
      : [],
  listActiveSharedRules: () => sharedRules,
  listTombstones: () => tombstones,
  getVerifiedThreadBundle: (id: ThreadId) =>
    id === WORKER_ID ? { payload: bundle, signature: "golden" } : null,
} as unknown as ConstitutionStore;

const rsiPolicy: RsiBehaviorPolicy = {
  ...DEFAULT_RSI_BEHAVIOR_POLICY,
  strategies: [
    {
      id: "strategy-1",
      area: "context",
      rule: "Read the worker's last message before reading more.",
      evidenceCount: 3,
      verified: true,
    },
  ],
};
const rsi = RsiService.of({
  getActiveBehaviorRulesText: () => Effect.succeed(renderActiveBehaviorRulesText(rsiPolicy)),
} as unknown as RsiService["Service"]);

const assembled = (appThread: typeof botThread) =>
  nukoWithSessionRules({ appThread }, findThread, { constitution }).pipe(
    Effect.map((ruled) => ruled.nukoSessionInstructions ?? ""),
    Effect.provideService(RsiService, rsi),
    Effect.runSync,
  );

// The Nuko registrations in McpHttpServer.layer. Upstream's toolkits carry no owner text.
const layerNukoTools = Layer.mergeAll(
  McpHttpServer.layerBotTools,
  McpHttpServer.toolkitRegistration(
    NukoRoutineTools.RoutineToolkit,
    NukoRoutineTools.routineToolHandlers,
  ),
  McpHttpServer.toolkitRegistration(NukoMaintenanceToolkit, nukoMaintenanceHandlers),
  registerBotMemoryTools(McpHttpServer.toolkitRegistration, {
    hindsight: {
      url: new URL("https://golden-hindsight.invalid/"),
      bots: new Map(),
      reservedBanks: new Set(),
      validBanks: true,
    },
  }),
  McpHttpServer.toolkitRegistration(OffTheRecordToolkit, offTheRecordHandlers),
  McpHttpServer.toolkitRegistration(
    NukoThreadMove.ThreadMoveToolkit,
    NukoThreadMove.threadMoveToolHandlers,
  ),
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  // Registration only stores tool definitions, so the handlers' services are never called.
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(BotHistorySearchService)({}),
      Layer.mock(BotService)({}),
      Layer.mock(CheckBackService)({}),
      Layer.mock(EventSinkV2)({}),
      Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
      Layer.mock(OpenWork)({}),
      Layer.mock(OrchestratorMcpService)({}),
      Layer.mock(PeerForwarding)({}),
      Layer.mock(PeerMcpClient)({}),
      Layer.mock(ProjectService)({}),
      Layer.mock(ProjectionStoreV2)({}),
      Layer.mock(ProviderRegistry)({}),
      Layer.mock(RoutineService)({}),
      Layer.mock(ScheduledTaskService)({}),
      ServerConfig.layerTest(process.cwd(), { prefix: "nuko-prompt-golden-" }),
      Layer.mock(ThreadManagementService)({}),
      Layer.mock(WatcherService)({}),
      NodeSqliteClient.layer({ filename: ":memory:" }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// T3's orchestration guidance, with its standing Bot messages section, as each provider gets it.
const orchestrationSurface = (): ReadonlyArray<string> => {
  const prompt = "Check the login screen.";
  const codex = (nativeSubagents: boolean) =>
    JSON.stringify(
      buildCodexAdditionalContext(
        { model: "gpt-golden" },
        { browser: true, device: true, nativeSubagents },
      ),
      null,
      2,
    );
  return [
    `=== orchestration: Claude Code system prompt append and Pi ===\n${t3CodeOrchestrationInstructions()}`,
    `=== orchestration: Codex additional context (native subagents) ===\n${codex(true)}`,
    `=== orchestration: Codex additional context (no native subagents) ===\n${codex(false)}`,
    `=== orchestration: OpenCode system prompt ===\n${t3OrchestrationSystemPrompt(true, true, true)}`,
    `=== orchestration: Cursor first prompt ===\n${t3OrchestrationPrompt({
      prompt,
      hasT3Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    })}`,
    `=== orchestration: ACP first prompt ===\n${t3AcpPromptWithInstructions({
      prompt,
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: true,
        hasBrowserTools: true,
      },
    })}`,
  ];
};

// Built per render, after the owner is set: registration renders owner text.
const registeredTools = () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return mcp.tools.map(({ tool }) => tool);
  }).pipe(Effect.provide(layerNukoTools), Effect.scoped, Effect.runPromise);

const renderSurface = async (who: NukoOwner): Promise<string> => {
  setNukoOwner(who);
  const sections: Array<string> = [];
  for (const [variant, token] of [
    ["without 1Password", ""],
    ["with 1Password", "op-test-token"],
  ] as const) {
    vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", token);
    const instructions = botSessionInstructions();
    sections.push(`=== botSessionInstructions (${variant}) ===\n${instructions}`);
    sections.push(
      `=== nukoCodexRuleEntries (${variant}) ===\n${JSON.stringify(nukoCodexRuleEntries(instructions), null, 2)}`,
    );
    for (const [kind, thread] of [
      ["Bot with attested rules and an RSI strategy", botThread],
      ["fork of a Bot", forkThread],
      ["worker with a lineage bundle", workerThread],
    ] as const) {
      const rules = assembled(thread);
      sections.push(`=== session rules: ${kind} (${variant}) ===\n${rules}`);
      sections.push(
        `=== nukoCodexRuleEntries: ${kind} (${variant}) ===\n${JSON.stringify(nukoCodexRuleEntries(rules), null, 2)}`,
      );
    }
  }
  sections.push(...orchestrationSurface());
  for (const tool of await registeredTools()) {
    sections.push(`=== tool ${tool.name} ===\n${JSON.stringify(tool, null, 2)}`);
  }
  return `${sections.join("\n\n")}\n`;
};

describe("Nuko prompt surface golden", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    setNukoOwner(TEST_OWNER);
  });

  it("renders what a Bot's provider receives byte for byte for the test owner", async () => {
    const rendered = await renderSurface(TEST_OWNER);
    if (process.env.NUKO_UPDATE_PROMPT_GOLDEN === "1") {
      NodeFS.writeFileSync(GOLDEN_URL, rendered);
    }
    expect(rendered).toBe(NodeFS.readFileSync(GOLDEN_URL, "utf8"));
  });

  it.each([
    { name: "Sam", pronouns: "they" },
    { name: "Maria", pronouns: "she" },
    { name: "", pronouns: "he" },
  ] satisfies ReadonlyArray<NukoOwner>)(
    "names $name ($pronouns) instead of the test owner",
    async (who) => {
      const rendered = await renderSurface(who);
      const words = ownerWords(who);
      expect(rendered).toContain(who.name === "" ? "the user" : who.name);
      expect(rendered).toContain(`count as ${words.possessive}.`);
      expect(rendered).toContain(
        `${words.possessive} own decisions still need ${words.their} approval`,
      );
      expect(rendered).toContain(`never carries ${words.their} authority`);
      // The two sender markers quote the line T3 writes (nukoBotTurnLine) and name the same owner.
      expect(rendered).toContain(`"acting for ${words.name}"`);
      expect(rendered).toContain(`"in a turn ${words.name} started"`);
      expect(rendered).not.toMatch(new RegExp(`\\b${TEST_OWNER.name}\\b`, "u"));
      expect(hasOwnerTokens(rendered)).toBe(false);
      // The surface has no other "he" in it, so any left over would be the owner's.
      expect(rendered.match(/\b(?:[Hh]e|[Hh]is|[Hh]im|[Hh]imself)\b/gu) ?? []).toEqual([]);
    },
  );

  it("agrees each verb whose subject is they", async () => {
    const rendered = await renderSurface({ name: "Sam", pronouns: "they" });
    expect(rendered).toContain("when they state or change one");
    expect(rendered).not.toMatch(
      /\bthey (?:needs|writes|says|gets|confirms|asks|sends|hears|corrects|states|changes|works|edits)\b/u,
    );
  });
});
