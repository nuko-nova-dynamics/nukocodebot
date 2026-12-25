import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpDelegateTaskResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  nukoDelegateTaskPluginQuestionNext,
  nukoDelegatedPluginPromptNotice,
  nukoIsPluginUserInput,
  nukoIsPluginUserInputItemId,
  nukoRestoreRawQuestionKeys,
} from "./pluginUserInput.ts";

describe("nukoIsPluginUserInput", () => {
  it("matches Claude Code plugin ui.ask toolUseIDs only", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    assert.isTrue(
      nukoIsPluginUserInput({
        driver: claude,
        nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
      }),
    );
    assert.isFalse(
      nukoIsPluginUserInput({
        driver: claude,
        nativeId: "toolu_01MGB3Mp4nLQYi5evyn7ax56",
      }),
    );
    assert.isFalse(
      nukoIsPluginUserInput({
        driver: claude,
        nativeId: "toolu_plugin_agent_1ad489a73f364c85aab8a2d74d181dac",
      }),
    );
    assert.isFalse(
      nukoIsPluginUserInput({
        driver: codex,
        nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
      }),
    );
    assert.isFalse(nukoIsPluginUserInput({ driver: claude, nativeId: null }));
    assert.isFalse(nukoIsPluginUserInput(null));
    assert.isFalse(nukoIsPluginUserInput(undefined));
  });
});

describe("nukoIsPluginUserInputItemId", () => {
  it("parses derived approvalTurnItem ids for Claude plugin prompts only", () => {
    const encode = (requestId: string) =>
      `turn-item:runtime-request:${encodeURIComponent(requestId)}`;
    assert.isTrue(
      nukoIsPluginUserInputItemId(
        encode(
          "runtime-request:provider:claudeAgent:provider-turn:turn-1:native-request:toolu_plugin_567e1055accd42dd9abfff133be6a4d6:3df7d6c6-ef2e-4e73-aab6-49fe09a1471a",
        ),
      ),
    );
    assert.isFalse(
      nukoIsPluginUserInputItemId(
        encode(
          "runtime-request:provider:claudeAgent:provider-turn:turn-1:native-request:toolu_plugin_agent_567e1055accd42dd9abfff133be6a4d6:uuid",
        ),
      ),
    );
    assert.isFalse(
      nukoIsPluginUserInputItemId(
        encode(
          "runtime-request:provider:claudeAgent:provider-turn:toolu_plugin_spoof:native-request:toolu_01abc:uuid",
        ),
      ),
    );
    assert.isFalse(
      nukoIsPluginUserInputItemId(
        encode(
          "runtime-request:provider:codex:provider-turn:turn-1:native-request:toolu_plugin_567e1055accd42dd9abfff133be6a4d6:uuid",
        ),
      ),
    );
    assert.isFalse(nukoIsPluginUserInputItemId("question"));
    assert.isFalse(nukoIsPluginUserInputItemId("turn-item:runtime-request:%ZZ"));
  });
});

describe("nukoRestoreRawQuestionKeys", () => {
  it("restores untrimmed question keys and preserves own __proto__ answers", () => {
    const raw = "Let Claude use ELEVENLABS_API_KEY for this? \n\necho ok\n";
    assert.deepEqual(
      nukoRestoreRawQuestionKeys({ [raw.trim()]: "Always allow" }, [{ question: raw }]),
      { [raw]: "Always allow" },
    );
    assert.deepEqual(nukoRestoreRawQuestionKeys({ [raw]: "Allow once" }, [{ question: raw }]), {
      [raw]: "Allow once",
    });
    assert.deepEqual(
      nukoRestoreRawQuestionKeys({ "Pick one": "A" }, [
        { question: "Pick one " },
        { question: "Pick one\n" },
      ]),
      { "Pick one": "A" },
    );
    assert.deepEqual(
      nukoRestoreRawQuestionKeys({ "Pick one": "A" }, [
        { question: "Pick one" },
        { question: "Pick one " },
      ]),
      { "Pick one": "A" },
    );
    const twoQuestions = Object.fromEntries([
      ["__proto__", "Keep prototype key"],
      [raw.trim(), "Always allow"],
    ]);
    const restored = nukoRestoreRawQuestionKeys(twoQuestions, [
      { question: "__proto__" },
      { question: raw },
    ]);
    assert.isTrue(Object.hasOwn(restored, "__proto__"));
    assert.equal(
      Object.getOwnPropertyDescriptor(restored, "__proto__")?.value,
      "Keep prototype key",
    );
    assert.equal(restored[raw], "Always allow");
  });
});

describe("nukoDelegatedPluginPromptNotice", () => {
  it("directs parent agents to the child thread card for plugin prompts only", () => {
    const task = {
      id: NodeId.make("task:1"),
      childThreadId: ThreadId.make("child:1"),
    };
    const pluginNotice = nukoDelegatedPluginPromptNotice(task, {
      id: RuntimeRequestId.make("req:plugin"),
      nativeRequestRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
        strength: "strong",
      },
    });
    assert.isDefined(pluginNotice);
    assert.include(pluginNotice, "user-only approval prompt");
    assert.include(pluginNotice, "cannot answer it with t3_pending_request");
    assert.notInclude(pluginNotice, "action read");
    assert.include(pluginNotice, "child:1");
    assert.isUndefined(
      nukoDelegatedPluginPromptNotice(task, {
        id: RuntimeRequestId.make("req:model"),
        nativeRequestRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: "toolu_01MGB3Mp4nLQYi5evyn7ax56",
          strength: "strong",
        },
      }),
    );
  });
});

describe("nukoDelegateTaskPluginQuestionNext", () => {
  it("adds user-only card guidance for blocking plugin prompts only", () => {
    const baseResult = {
      childThreadId: ThreadId.make("child:plugin"),
      link: "[Child](t3-thread://v2/env/child:plugin)",
      hasPendingQuestion: true,
    } as OrchestratorMcpDelegateTaskResult;
    const now = DateTime.nowUnsafe();
    const request = (nativeId: string): OrchestrationV2RuntimeRequest => ({
      id: RuntimeRequestId.make(`req:${nativeId}`),
      nodeId: NodeId.make("node:1"),
      providerTurnId: null,
      nativeRequestRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId,
        strength: "strong",
      },
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("sess:1") },
      createdAt: now,
      resolvedAt: null,
    });
    const pluginResult = nukoDelegateTaskPluginQuestionNext(baseResult, [
      request("toolu_plugin_1ad489a73f364c85aab8a2d74d181dac"),
    ]);
    assert.isDefined(pluginResult.next);
    assert.include(pluginResult.next, "[Child](t3-thread://v2/env/child:plugin)");
    assert.include(pluginResult.next, "cannot answer it with t3_pending_request (action respond)");
    assert.notInclude(pluginResult.next, "action read");

    const modelResult = nukoDelegateTaskPluginQuestionNext(baseResult, [
      request("toolu_01MGB3Mp4nLQYi5evyn7ax56"),
    ]);
    assert.isUndefined(modelResult.next);
  });
});
