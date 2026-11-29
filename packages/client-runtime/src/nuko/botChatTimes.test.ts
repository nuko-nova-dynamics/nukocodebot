import { describe, expect, it } from "vite-plus/test";

import { nukoOpensTimeGap } from "./botChatTimes.ts";

describe("nukoOpensTimeGap", () => {
  it("opens a group at the first message and after a half-hour pause, not before", () => {
    expect(nukoOpensTimeGap("2026-11-29T08:00:00Z", null)).toBe(true);
    expect(nukoOpensTimeGap("2026-11-29T08:29:00Z", "2026-11-29T08:00:00Z")).toBe(false);
    expect(nukoOpensTimeGap("2026-11-29T08:30:00Z", "2026-11-29T08:00:00Z")).toBe(true);
  });
});
