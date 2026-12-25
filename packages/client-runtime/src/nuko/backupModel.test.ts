import {
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { NukoChainConfig } from "@t3tools/contracts/nuko";
import type { NukoProviderHealth } from "@t3tools/contracts/nuko/backupModel";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveNukoBackupNotice } from "./backupModel.ts";

const now = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" };
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" };
const threadId = ThreadId.make("bot");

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
  it("switches to fallback or user default on signed-out failure and skips disabled project providers", () => {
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

    const userDefault = { instanceId: codex.instanceId, model: "gpt-6-luna" };
    const codexWithLuna = provider(codex);
    const withDefault = deriveNukoBackupNotice({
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
    expect(withDefault?.kind === "switch" ? withDefault.target : null).toEqual(userDefault);

    expect(
      deriveNukoBackupNotice({
        thread: bot(),
        runs: [run("failed")],
        turnItems: [failureItem("provider_error")],
        providers: signedOut,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [ProjectId.make("project:acme")]: {
              defaultModelSelection: userDefault,
              providerInstances: { [codex.instanceId]: { enabled: false } },
            },
          },
        } as typeof DEFAULT_SERVER_SETTINGS,
      }),
    ).toBeNull();
  });

  it("returns null while loading, on usage_limit, or when healthy; reports onBackup while active", () => {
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

    expect(
      deriveNukoBackupNotice({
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
      }),
    ).toEqual({ kind: "onBackup", backup: codex, main: claude, reason: "signed_out" });
  });

  it("short-circuits non-Bot threads before mapping providers", () => {
    let mapCalls = 0;
    const trackedProviders = new Proxy(signedOut, {
      get(target, prop, receiver) {
        if (prop === "map") {
          mapCalls += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(
      deriveNukoBackupNotice({
        thread: {
          botConfig: null,
          lineage: { parentThreadId: null },
          modelSelection: claude,
          projectId: ProjectId.make("project:acme"),
        },
        runs: [run("failed")],
        turnItems: [failureItem("provider_error")],
        providers: trackedProviders,
        settings: DEFAULT_SERVER_SETTINGS,
      }),
    ).toBeNull();
    expect(mapCalls).toBe(0);
  });
});
