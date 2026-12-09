import { describe, expect, it } from "vite-plus/test";

import { nukoMenuBarBotState } from "./menuBar.logic";

describe("nukoMenuBarBotState", () => {
  it("maps a Bot's status to the menu bar's three states", () => {
    expect(nukoMenuBarBotState({ state: "idle", mood: "happy", needsYou: 0 })).toBe("idle");
    expect(nukoMenuBarBotState({ state: "thinking", mood: "neutral", needsYou: 0 })).toBe(
      "working",
    );
    expect(nukoMenuBarBotState({ state: "working", mood: "neutral", needsYou: 0 })).toBe("working");
    // A Bot whose own skills need Julio still counts, though its avatar does not wait.
    expect(nukoMenuBarBotState({ state: "working", mood: "neutral", needsYou: 1 })).toBe(
      "attention",
    );
    expect(nukoMenuBarBotState({ state: "blocked", mood: "neutral", needsYou: 0 })).toBe(
      "attention",
    );
  });
});
