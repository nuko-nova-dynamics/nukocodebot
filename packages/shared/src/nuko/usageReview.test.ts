import { describe, expect, it } from "vite-plus/test";

import { nukoUnnamedBotLabel, nukoUsageBotUnnamed } from "./usageReview.ts";

describe("Review my usage: Bots the server cannot name", () => {
  it("recognizes the thread-id stand-in and nothing else", () => {
    const botThreadId = "475d6e6f-78b1-4c3e-9f0a-123456789abc";
    expect(nukoUsageBotUnnamed({ botThreadId, botName: nukoUnnamedBotLabel(botThreadId) })).toBe(
      true,
    );
    expect(nukoUsageBotUnnamed({ botThreadId, botName: "Nico" })).toBe(false);
  });
});
