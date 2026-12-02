import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  type NukoChainConfig,
  type NukoProviderHealth,
  type OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveNukoBackupNotice, nukoOnBackupText, nukoTroubleText } from "./backupModel.ts";

const now = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" };
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" };

const provider = (
  selection: typeof claude,
  overrides: Partial<NukoProviderHealth> = {},
): NukoProviderHealth & { driver: never; displayName: string } => ({
  instanceId: selection.instanceId,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [
    {
      slug: selection.model,
      name: selection.model,
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  driver: undefined as never,
  displayName: selection.instanceId === claude.instanceId ? "Claude" : "Codex",
  ...overrides,
});

const threadId = ThreadId.make("bot");
const run = (status: OrchestrationV2Run["status"], modelSelection = claude) =>
  ({
    id: RunId.make("run-1"),
    threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message-1"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  }) as unknown as OrchestrationV2Run;

const failureItem = (failureClass: "provider_error" | "usage_limit") => ({
  id: TurnItemId.make("error"),
  threadId,
  runId: RunId.make("run-1"),
  nodeId: NodeId.make("root"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  type: "error" as const,
  status: "failed" as const,
  title: "Failed",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  failure: { class: failureClass, message: "It failed", code: null, retryable: null },
});

const bot = (botConfig: NukoChainConfig = {}, modelSelection = claude) => ({
  botConfig,
  lineage: { parentThreadId: null },
  modelSelection,
  projectId: ProjectId.make("project:acme"),
});

const signedOut = [provider(claude, { auth: { status: "unauthenticated" } }), provider(codex)];

describe("deriveNukoBackupNotice", () => {
  it("offers a switch to another provider when the Bot's provider is signed out", () => {
    expect(
      deriveNukoBackupNotice({
        thread: bot(),
        runs: [run("failed")],
        turnItems: [failureItem("provider_error")],
        providers: signedOut,
      }),
    ).toEqual({
      kind: "switch",
      failedRunId: RunId.make("run-1"),
      failed: claude,
      trouble: "signed_out",
      target: codex,
      failureMessage: "It failed",
    });
  });

  it("offers the user's own default model before another provider's", () => {
    const userDefault = { instanceId: codex.instanceId, model: "gpt-6-luna" };
    const codexWithLuna = provider(codex);
    const notice = deriveNukoBackupNotice({
      thread: bot(),
      runs: [run("failed")],
      turnItems: [failureItem("provider_error")],
      providers: [
        signedOut[0]!,
        {
          ...codexWithLuna,
          models: [
            ...codexWithLuna.models,
            { slug: "gpt-6-luna", name: "gpt-6-luna", isCustom: false, capabilities: null },
          ],
        },
      ],
      settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: userDefault },
    });
    expect(notice?.kind === "switch" ? notice.target : null).toEqual(userDefault);
  });

  it("skips a project default on a provider the project turned off", () => {
    const projectDefault = { instanceId: codex.instanceId, model: "gpt-6-luna" };
    const notice = deriveNukoBackupNotice({
      thread: bot(),
      runs: [run("failed")],
      turnItems: [failureItem("provider_error")],
      providers: signedOut,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [ProjectId.make("project:acme")]: {
            defaultModelSelection: projectDefault,
            providerInstances: { [codex.instanceId]: { enabled: false } },
          },
        },
      } as typeof DEFAULT_SERVER_SETTINGS,
    });
    expect(notice).toBeNull();
  });

  it("offers no provider the Bot's project turned off", () => {
    const projectOff = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [ProjectId.make("project:acme")]: {
          providerInstances: { [codex.instanceId]: { enabled: false } },
        },
      },
    } as typeof DEFAULT_SERVER_SETTINGS;
    expect(
      deriveNukoBackupNotice({
        thread: bot(),
        runs: [run("failed")],
        turnItems: [failureItem("provider_error")],
        providers: signedOut,
        settings: projectOff,
      }),
    ).toBeNull();
  });

  it("says nothing while providers load, for a usage limit, or when the provider looks fine", () => {
    const base = { thread: bot(), runs: [run("failed")] };
    expect(
      deriveNukoBackupNotice({
        ...base,
        turnItems: [failureItem("provider_error")],
        providers: [],
      }),
    ).toBeNull();
    expect(
      deriveNukoBackupNotice({
        ...base,
        turnItems: [failureItem("usage_limit")],
        providers: signedOut,
      }),
    ).toBeNull();
    expect(
      deriveNukoBackupNotice({
        ...base,
        turnItems: [failureItem("provider_error")],
        providers: [provider(claude), provider(codex)],
      }),
    ).toBeNull();
  });

  it("shows the backup line while the Bot answers on its backup", () => {
    const notice = deriveNukoBackupNotice({
      thread: bot(
        {
          backupModel: codex,
          onBackup: {
            main: claude,
            backup: codex,
            reason: "signed_out",
            since: "2026-12-01T10:00:00.000Z",
          },
        },
        codex,
      ),
      runs: [run("completed", codex)],
      turnItems: [],
      providers: signedOut,
    });
    expect(notice).toEqual({ kind: "onBackup", backup: codex, main: claude, reason: "signed_out" });
    expect(notice?.kind === "onBackup" ? nukoOnBackupText(notice, signedOut) : null).toBe(
      "Answering on gpt-6.2-sol: Claude is signed out. Back to claude-opus-5-5 once it answers.",
    );
  });

  it("names a removed model", () => {
    expect(nukoTroubleText("model_removed", { provider: "Claude", model: "Opus 4" })).toBe(
      "Claude no longer offers Opus 4.",
    );
  });
});
