import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  // nuko: a Bot's rules ride with the orchestration text, so they come back after compaction.
  it("send a Bot's rules on the first prompt and after compaction, not on every turn", () => {
    const rules = "[Nuko Bot rules] Ask Julio first.";
    const cursor = (orchestrationDelivered: boolean, hasT3Mcp = true) =>
      t3OrchestrationPrompt({
        prompt: "Check the inbox.",
        hasT3Mcp,
        hasDeviceTools: false,
        orchestrationDelivered,
        deviceInstructionsDelivered: false,
        nukoSessionInstructions: rules,
      });
    assert.include(cursor(false), rules);
    assert.equal(cursor(true), "Check the inbox.");
    assert.include(cursor(false, false), rules);

    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      nukoSessionInstructions: rules,
    } as const;
    assert.include(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), rules);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    // A mode switch resends the mode text, not another copy of the rules.
    const planned = t3AcpPromptWithInstructions({
      prompt: "Plan it.",
      state: { ...state, interactionMode: "plan" },
      previousState: state,
    });
    assert.include(planned, "interaction mode: Plan");
    assert.notInclude(planned, rules);
    // A slash command must lead, so unsent rules follow it as its arguments.
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "/review staged", state }),
      `/review staged\n\n${rules}`,
    );
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "/review staged", state, previousState: state }),
      "/review staged",
    );
    for (const control of ["/compact", "/compact keep the plan", " /Logout ", "/goal ship it"])
      assert.equal(t3AcpPromptWithInstructions({ prompt: control, state }), control);

    // Cursor tracks the rules apart from its orchestration text.
    const told = (orchestrationDelivered: boolean, nukoSessionInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the inbox.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered,
        deviceInstructionsDelivered: false,
        nukoSessionInstructions: rules,
        nukoSessionInstructionsDelivered,
      });
    assert.include(told(true, false), rules);
    assert.notInclude(told(false, true), rules);
  });
});
