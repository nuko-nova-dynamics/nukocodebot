import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ANSWER_GUARD_MS, noteAnswer, requestSleeps, wakeRequest } from "./answerGuard.ts";

describe("the answer guard", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it("keeps a late second tap from answering a request it did not open", () => {
    expect(requestSleeps("refund")).toBe(false);
    noteAnswer("migrate");
    vi.advanceTimersByTime(3_000);
    expect(requestSleeps("refund")).toBe(true);
    expect(requestSleeps("migrate")).toBe(false);
  });

  it("wakes only the request that was tapped", () => {
    noteAnswer("migrate");
    wakeRequest("refund");
    expect(requestSleeps("refund")).toBe(false);
    expect(requestSleeps("erase")).toBe(true);
  });

  it("ends by itself, counted from the last answer", () => {
    noteAnswer("migrate");
    vi.advanceTimersByTime(ANSWER_GUARD_MS - 1);
    noteAnswer("refund");
    vi.advanceTimersByTime(ANSWER_GUARD_MS - 1);
    expect(requestSleeps("erase")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(requestSleeps("erase")).toBe(false);
  });
});
