import { assert, describe, it } from "@effect/vitest";
import { MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { resolveAdaptiveInferencePolicy } from "../inferenceRouter.ts";
import {
  nukoDreamFallbackDispatch,
  nukoDreamFallbackMessageId,
  nukoDreamFallbackSelection,
} from "./dreamFallback.ts";

const opencode = ProviderInstanceId.make("opencode");
const claude = ProviderInstanceId.make("claude");
const codex = ProviderInstanceId.make("codex");

// Flash advertises only low, high and max.
const flashVariants = {
  id: "variant",
  label: "Reasoning",
  type: "select" as const,
  options: [
    { id: "default", label: "Default" },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
  ],
  currentValue: "default",
};

const provider = (
  instanceId: ProviderInstanceId,
  driver: string,
  models: ReadonlyArray<string>,
  auth: "authenticated" | "unauthenticated" = "authenticated",
) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: driver === "opencode" ? "1.19.5" : "1.0.0",
    status: "ready",
    auth: { status: auth },
    checkedAt: "2026-12-10T00:00:00.000Z",
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [flashVariants] },
    })),
  }) as unknown as ServerProvider;

const ember: ModelSelection = { instanceId: opencode, model: "opencode/muse-ember-1.1-free" };
const flashLow: ModelSelection = {
  instanceId: opencode,
  model: "px/go-deepseek-v4.1-flash",
  options: [{ id: "variant", value: "low" }],
};
const providers = [
  provider(opencode, "opencode", [ember.model, flashLow.model]),
  provider(claude, "claudeAgent", ["claude-opus-5-5"]),
  provider(codex, "codex", ["gpt-6.2-sol"]),
];
const failedRun = {
  status: "failed" as const,
  modelSelection: ember,
  userMessageId: MessageId.make("msg:dream"),
};
const decide = (overrides: Partial<Parameters<typeof nukoDreamFallbackSelection>[0]> = {}) =>
  nukoDreamFallbackSelection({
    providers,
    failedRun,
    occurrenceMessageId: "msg:dream",
    fallbackModel: flashLow,
    claudeManagedHooks: () => false,
    ...overrides,
  });

describe("nightly dream fallback", () => {
  it("retries on the routine's fallback model, keeping its variant", () => {
    assert.deepStrictEqual(decide(), flashLow);
  });

  it("never sends a prompt the safety filter stopped to the fallback model", () => {
    assert.isNull(decide({ safetyStopped: true }));
  });

  it("skips completed and interrupted runs and the retry itself", () => {
    assert.isNull(decide({ failedRun: { ...failedRun, status: "completed" } }));
    assert.isNull(decide({ failedRun: { ...failedRun, status: "interrupted" } }));
    assert.isNull(
      decide({
        failedRun: { ...failedRun, userMessageId: nukoDreamFallbackMessageId("occ:1") },
      }),
    );
    assert.isNull(decide({ fallbackModel: null }));
    assert.isNull(decide({ fallbackModel: ember }));
  });

  it("refuses a fallback that cannot keep the run tool-free on the thread's provider", () => {
    // Another instance: the worker thread stays on the instance it was marked tool-free for.
    assert.isNull(decide({ fallbackModel: { instanceId: claude, model: "claude-opus-5-5" } }));
    // A provider that cannot run without tools.
    assert.isNull(
      decide({
        failedRun: { ...failedRun, modelSelection: { instanceId: codex, model: "gpt-6.1-terra" } },
        fallbackModel: { instanceId: codex, model: "gpt-6.2-sol" },
      }),
    );
    // A model its provider no longer offers, or a provider signed out.
    assert.isNull(decide({ fallbackModel: { ...flashLow, model: "px/gone" } }));
    assert.isNull(
      decide({
        providers: [
          provider(opencode, "opencode", [ember.model, flashLow.model], "unauthenticated"),
        ],
      }),
    );
  });

  it("refuses an OpenCode 1.x fallback on a shared server, not a 2.x one", () => {
    assert.isNull(decide({ openCodeServerUrl: "http://127.0.0.1:4096" }));
    assert.deepStrictEqual(decide({ openCodeServerUrl: " " }), flashLow);
    const [openCode, ...others] = providers;
    const openCode2 = [{ ...openCode!, version: "2.5.1" }, ...others];
    assert.deepStrictEqual(decide({ providers: openCode2 }), flashLow);
    assert.deepStrictEqual(
      decide({ providers: openCode2, openCodeServerUrl: "http://127.0.0.1:4096" }),
      flashLow,
    );
  });

  it("reads Claude's managed hooks only for a Claude fallback", () => {
    const claudeRun = {
      ...failedRun,
      modelSelection: { instanceId: claude, model: "claude-sonnet-5-5" },
    };
    const claudeFallback = { instanceId: claude, model: "claude-opus-5-5" };
    assert.isNull(
      decide({
        failedRun: claudeRun,
        fallbackModel: claudeFallback,
        claudeManagedHooks: () => true,
      }),
    );
    assert.deepStrictEqual(
      decide({ failedRun: claudeRun, fallbackModel: claudeFallback }),
      claudeFallback,
    );
    assert.deepStrictEqual(
      decide({
        claudeManagedHooks: () => {
          throw new Error("managed hooks read for an OpenCode fallback");
        },
      }),
      flashLow,
    );
  });

  it("sends the retry as the routine's own prompt on the fallback model", () => {
    const command = nukoDreamFallbackDispatch({
      occurrenceId: "occ:1",
      taskId: ScheduledTaskId.make("task:dream"),
      threadId: ThreadId.make("thread:dream-worker"),
      prompt: { text: "dream prompt", createdBy: "user", creationSource: "server" },
      modelSelection: flashLow,
    });
    assert.strictEqual(command.type, "message.dispatch");
    assert.strictEqual(command.messageId, nukoDreamFallbackMessageId("occ:1"));
    assert.strictEqual(command.scheduledTaskId, "task:dream");
    assert.strictEqual(command.text, "dream prompt");
    assert.deepStrictEqual(command.modelSelection, flashLow);
  });
});

describe("dream effort policy on OpenCode", () => {
  const dream = (modelSelection: ModelSelection, consecutiveFailures = 0) =>
    resolveAdaptiveInferencePolicy({
      taskKind: "dream",
      modelSelection,
      providers,
      consecutiveFailures,
      preserveExplicitEffort: true,
    }).modelSelection;
  const variantOf = (selection: ModelSelection) =>
    selection.options?.find((option) => option.id === "variant")?.value;

  it("never raises a Flash variant to max and keeps an explicit one", () => {
    assert.strictEqual(variantOf(dream(flashLow)), "low");
    assert.strictEqual(variantOf(dream(flashLow, 3)), "low");
    const flashDefault = { instanceId: opencode, model: flashLow.model };
    assert.isUndefined(variantOf(dream(flashDefault)));
    assert.isUndefined(variantOf(dream(flashDefault, 3)));
  });
});
