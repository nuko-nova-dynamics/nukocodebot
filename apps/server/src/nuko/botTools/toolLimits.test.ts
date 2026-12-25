import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";
import { describe, expect, it } from "vite-plus/test";

import { advertisedJsonSchema } from "../../mcp/advertisedJsonSchema.ts";
import { NukoBotAsk } from "../botChat/askTool.ts";
import { NukoBotGoalsUpdate } from "../botGoalsTool.ts";
import { NukoBotCheckBack } from "../checkBacks/tool.ts";

const property = (tool: Tool.Any, name: string) =>
  (advertisedJsonSchema(tool) as { properties: Record<string, { anyOf?: Array<unknown> }> })
    .properties[name];

// Bots hit these limits about 90 times in two weeks while the published schema hid them.
describe("Bot tool text limits", () => {
  it.each([
    [NukoBotCheckBack.name, NukoBotCheckBack, "note", 2_000],
    [NukoBotCheckBack.name, NukoBotCheckBack, "in", 32],
    [NukoBotAsk.name, NukoBotAsk, "question", 500],
    [NukoBotGoalsUpdate.name, NukoBotGoalsUpdate, "text", 200],
  ] as const)("%s publishes %s with its limit and description", (_, tool, name, maxLength) => {
    const published = property(tool, name);
    expect(published).toMatchObject({ type: "string", maxLength });
    expect(published).toHaveProperty("description");
  });

  it.each([
    ["criteria", 400],
    ["waitingOn", 200],
  ] as const)("t3_bot_goals_update publishes %s's limit beside null", (name, maxLength) => {
    expect(property(NukoBotGoalsUpdate, name)?.anyOf).toContainEqual({
      type: "string",
      maxLength,
    });
  });

  it("still trims a note and refuses a blank one", () => {
    const decode = Schema.decodeUnknownSync(NukoBotCheckBack.parametersSchema);
    expect(decode({ action: "schedule", note: "  check the deploy  " }).note).toBe(
      "check the deploy",
    );
    expect(() => decode({ action: "schedule", note: "   " })).toThrow();
    expect(() => decode({ action: "schedule", note: "x".repeat(2_001) })).toThrow();
  });
});
