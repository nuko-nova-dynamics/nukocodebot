// oxlint-disable effecttsgo/global-date -- Fixed instants keep the one-hour window assertions deterministic.
import { describe, expect, it } from "vite-plus/test";

import { assessGroupChatTokenBurn, groupChatBurnNowMs } from "./groupChatUsage.ts";

describe("assessGroupChatTokenBurn", () => {
  const now = Date.parse("2026-12-09T18:00:00Z");

  it("returns none for 1:1 chats or groups with fewer than 2 members", () => {
    expect(
      assessGroupChatTokenBurn({
        isGroup: false,
        memberCount: 2,
        messages: [{ createdAt: "2026-12-09T17:55:00Z" }],
        nowMs: now,
      }).level,
    ).toBe("none");

    expect(
      assessGroupChatTokenBurn({
        isGroup: true,
        memberCount: 1,
        messages: [{ createdAt: "2026-12-09T17:55:00Z" }],
        nowMs: now,
      }).level,
    ).toBe("none");
  });

  it("returns notice for quiet multi-Bot group chats", () => {
    const result = assessGroupChatTokenBurn({
      isGroup: true,
      memberCount: 3,
      messages: [{ createdAt: "2026-12-09T17:45:00Z" }, { createdAt: "2026-12-09T17:50:00Z" }],
      nowMs: now,
    });
    expect(result.level).toBe("notice");
    expect(result.recentCount).toBe(2);
  });

  it("escalates to high when a group chat has 6+ posts in the last hour", () => {
    const messages = Array.from({ length: 6 }, (_, idx) => ({
      createdAt: new Date(now - idx * 5 * 60_000).toISOString(),
    }));
    const result = assessGroupChatTokenBurn({
      isGroup: true,
      memberCount: 2,
      messages,
      nowMs: now,
    });
    expect(result.level).toBe("high");
    expect(result.recentCount).toBe(6);
  });

  it("escalates to high for 3+ Bots with 12+ total messages even across a longer span", () => {
    const messages = Array.from({ length: 12 }, (_, idx) => ({
      createdAt: new Date(now - (idx + 3) * 60 * 60_000).toISOString(),
    }));
    const result = assessGroupChatTokenBurn({
      isGroup: true,
      memberCount: 3,
      messages,
      nowMs: now,
    });
    expect(result.level).toBe("high");
    expect(result.totalCount).toBe(12);
  });
});

describe("groupChatBurnNowMs", () => {
  it("uses the newest message when the clock lags behind it", () => {
    const clock = Date.parse("2026-12-09T18:00:00Z");
    expect(groupChatBurnNowMs(clock, [{ createdAt: "2026-12-09T18:00:30Z" }])).toBe(
      Date.parse("2026-12-09T18:00:30Z"),
    );
    expect(groupChatBurnNowMs(clock, [{ createdAt: "2026-12-09T17:00:00Z" }])).toBe(clock);
  });
});
