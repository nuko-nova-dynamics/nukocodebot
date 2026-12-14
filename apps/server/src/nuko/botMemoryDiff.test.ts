import { describe, expect, it } from "@effect/vitest";

import {
  computeSectionDigest,
  decodeBotMemorySyncToken,
  diffBotMemorySnapshot,
} from "./botMemoryDiff.ts";

describe("botMemoryDiff (differential sinceToken reader)", () => {
  it("produces order-independent section digests", () => {
    expect(computeSectionDigest({ b: 2, a: { y: true, x: 1 } })).toBe(
      computeSectionDigest({ a: { x: 1, y: true }, b: 2 }),
    );
  });

  it("returns full snapshot on initial read and only changed sections on repeat reads", () => {
    const initialSnapshot = {
      instructions: "Always run vp run check:changed before push.\n".repeat(40),
      notes: Array.from({ length: 20 }, (_, i) => ({
        slug: `note-${i}`,
        title: `Topic ${i}`,
        summary: `Operational context for topic ${i}`,
      })),
      watches: [{ threadId: "t-1", reason: "worker" }],
      goals: [{ id: "g-1", title: "Ship v2" }],
      openWork: [{ threadId: "w-1", status: "running" }],
    };

    const first = diffBotMemorySnapshot({ snapshot: initialSnapshot });
    expect(first.changedSections.length).toBe(5);
    expect(first.unchangedSections).toEqual([]);
    expect(decodeBotMemorySyncToken(first.syncToken)).not.toBeNull();

    // Repeat read with zero changes.
    const unchanged = diffBotMemorySnapshot({
      snapshot: initialSnapshot,
      sinceToken: first.syncToken,
    });
    expect(unchanged.changedSections).toEqual([]);
    expect(unchanged.unchangedSections.length).toBe(5);
    expect(unchanged.delta).toEqual({});
    expect(unchanged.savingsRatio).toBeGreaterThan(0.8);

    // Repeat read after only `openWork` changes.
    const updatedSnapshot = {
      ...initialSnapshot,
      openWork: [{ threadId: "w-1", status: "completed" }],
    };
    const partial = diffBotMemorySnapshot({
      snapshot: updatedSnapshot,
      sinceToken: first.syncToken,
    });
    expect(partial.changedSections).toEqual(["openWork"]);
    expect(partial.unchangedSections).toEqual(["goals", "instructions", "notes", "watches"]);
    expect(partial.delta).toEqual({ openWork: updatedSnapshot.openWork });
    expect(partial.savingsRatio).toBeGreaterThan(0.7);
  });

  it("degrades gracefully to a full snapshot when given a malformed sinceToken", () => {
    const res = diffBotMemorySnapshot({
      snapshot: { instructions: "hello", watches: [] },
      sinceToken: "not-valid-base64!!!",
    });
    expect(res.changedSections).toEqual(["instructions", "watches"]);
    expect(res.unchangedSections).toEqual([]);
  });
});
