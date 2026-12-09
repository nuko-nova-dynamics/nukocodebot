import { describe, expect, it } from "@effect/vitest";

import {
  nukoMenuBarOpenBotAction,
  nukoMenuBarOverallState,
  nukoMenuBarParseOpenBotAction,
} from "./menuBar.ts";

describe("nukoMenuBarOverallState", () => {
  it("shows attention over working over idle", () => {
    expect(nukoMenuBarOverallState([])).toBe("idle");
    expect(nukoMenuBarOverallState([{ state: "idle" }, { state: "working" }])).toBe("working");
    expect(
      nukoMenuBarOverallState([{ state: "working" }, { state: "attention" }, { state: "idle" }]),
    ).toBe("attention");
  });
});

describe("nukoMenuBarOpenBotAction", () => {
  it("round-trips the Bot it opens and ignores other menu actions", () => {
    const bot = { environmentId: "env/1:a", threadId: "thread %2" };
    expect(nukoMenuBarParseOpenBotAction(nukoMenuBarOpenBotAction(bot))).toEqual(bot);
    expect(nukoMenuBarParseOpenBotAction("open-settings")).toBeNull();
    expect(nukoMenuBarParseOpenBotAction("nuko-open-bot:only-one-part")).toBeNull();
  });
});
