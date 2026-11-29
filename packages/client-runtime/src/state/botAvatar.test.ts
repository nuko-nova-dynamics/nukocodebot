import { describe, expect, it } from "vite-plus/test";

import { botHasUnseenMessage, botProgressLine } from "./botAvatar.ts";

describe("botHasUnseenMessage", () => {
  const messagedAt = "2026-11-29T06:00:00.000Z";

  it("is unread when the Bot messaged after the last visit", () => {
    expect(
      botHasUnseenMessage({ botConfig: { messagedAt }, lastVisitedAt: "2026-11-29T05:00:00.000Z" }),
    ).toBe(true);
  });

  it("is read once Julio visited after the message", () => {
    expect(
      botHasUnseenMessage({ botConfig: { messagedAt }, lastVisitedAt: "2026-11-29T07:00:00.000Z" }),
    ).toBe(false);
  });

  it("is unread when the chat was never opened, as for a Bot another Bot created", () => {
    expect(botHasUnseenMessage({ botConfig: { messagedAt }, lastVisitedAt: null })).toBe(true);
    expect(botHasUnseenMessage({ botConfig: { messagedAt } })).toBe(true);
  });

  it("is read when the Bot never messaged", () => {
    expect(botHasUnseenMessage({ botConfig: {}, lastVisitedAt: null })).toBe(false);
    expect(botHasUnseenMessage({ lastVisitedAt: "2026-11-29T05:00:00.000Z" })).toBe(false);
  });
});

describe("botProgressLine", () => {
  const progress = { runId: "run-2", text: "Checking the build" };

  it("shows the running turn's line", () => {
    expect(botProgressLine({ botConfig: { progress }, runtime: { activeRunId: "run-2" } })).toBe(
      "Checking the build",
    );
  });

  it("hides a line from an earlier turn and when nothing runs", () => {
    expect(botProgressLine({ botConfig: { progress }, runtime: { activeRunId: "run-3" } })).toBe(
      null,
    );
    expect(botProgressLine({ botConfig: { progress }, runtime: { activeRunId: null } })).toBe(null);
  });
});
