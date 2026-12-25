import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ANSWER_GUARD_MAX_MS,
  ANSWER_GUARD_MS,
  ANSWER_WAKE_MS,
  noteAnswer,
  requestSleeps,
  resetAnswerGuardForTests,
  showRequest,
  tapRequest,
  whenGuardEnds,
} from "./answerGuard.ts";

const went = Promise.resolve(true);
const failed = Promise.resolve(false);

describe("the answer guard", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    resetAnswerGuardForTests();
    vi.useRealTimers();
  });

  it("keeps a late second tap from answering a request it did not open", async () => {
    expect(tapRequest("refund")).toBe(true);
    noteAnswer("migrate", went);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(tapRequest("refund")).toBe(false);
    expect(tapRequest("migrate")).toBe(true);
  });

  it("holds back what would open under the finger until the guard ends", async () => {
    const opened: Array<string> = [];
    whenGuardEnds(() => opened.push("first"));
    noteAnswer("first", went);
    whenGuardEnds(() => opened.push("second"));
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS - 1);
    expect(opened).toEqual(["first"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toEqual(["first", "second"]);
  });

  it("ignores quick taps on a sleeping request until they pause for half a second", async () => {
    noteAnswer("migrate", went);
    for (let tap = 0; tap < 4; tap += 1) {
      expect(tapRequest("refund")).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(tapRequest("refund")).toBe(false);
    await vi.advanceTimersByTimeAsync(ANSWER_WAKE_MS - 1);
    expect(requestSleeps("refund")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(tapRequest("refund")).toBe(true);
    expect(tapRequest("erase")).toBe(false);
  });

  it("does not let a double tap through as the guard ends", async () => {
    noteAnswer("migrate", went);
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS - 100);
    expect(tapRequest("refund")).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(tapRequest("refund")).toBe(false);
  });

  it("counts from when the answered card is gone, however slow the connection", async () => {
    const hide = showRequest("migrate");
    noteAnswer("migrate", went);
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS * 2);
    expect(requestSleeps("refund")).toBe(true);
    hide();
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS - 1);
    expect(requestSleeps("refund")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestSleeps("refund")).toBe(false);
  });

  it("waits for every answer still on its way, not only the last one", async () => {
    const hideMigrate = showRequest("migrate");
    const hideRefund = showRequest("refund");
    noteAnswer("migrate", went);
    tapRequest("refund");
    await vi.advanceTimersByTimeAsync(ANSWER_WAKE_MS);
    noteAnswer("refund", went);
    hideRefund();
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS + 1_000);
    hideMigrate();
    expect(tapRequest("erase")).toBe(false);
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS + ANSWER_WAKE_MS);
    expect(tapRequest("erase")).toBe(true);
  });

  it("puts an earlier answered request to sleep too while its card is still there", async () => {
    showRequest("migrate");
    noteAnswer("migrate", went);
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS);
    tapRequest("refund");
    await vi.advanceTimersByTimeAsync(ANSWER_WAKE_MS);
    noteAnswer("refund", went);
    await vi.advanceTimersByTimeAsync(250);
    expect(tapRequest("migrate")).toBe(false);
  });

  it("counts from a failed answer, whose card stays", async () => {
    showRequest("migrate");
    noteAnswer("migrate", failed);
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS);
    expect(requestSleeps("refund")).toBe(false);
  });

  it("takes one answer at a time for a request, and another after a failure", async () => {
    let fail = (_went: boolean) => {};
    noteAnswer("migrate", new Promise((resolve) => (fail = resolve)));
    expect(tapRequest("migrate")).toBe(false);
    fail(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(tapRequest("migrate")).toBe(true);
  });

  it("does not take a second answer while the answered card is still there", async () => {
    showRequest("migrate");
    noteAnswer("migrate", went);
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MS - 1);
    expect(tapRequest("migrate")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(tapRequest("migrate")).toBe(true);
  });

  it("takes an answer again in the end when a card closed and came back without a reply", async () => {
    showRequest("stuck")();
    noteAnswer("stuck", new Promise(() => {}));
    showRequest("stuck")();
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MAX_MS - 1);
    expect(tapRequest("stuck")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(tapRequest("stuck")).toBe(true);
  });

  it("ends by itself when no reply ever comes", async () => {
    showRequest("stuck");
    noteAnswer("stuck", new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(ANSWER_GUARD_MAX_MS + ANSWER_GUARD_MS);
    expect(requestSleeps("refund")).toBe(false);
  });
});
