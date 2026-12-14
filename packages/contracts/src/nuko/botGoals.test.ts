import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  NUKO_BOT_GOALS_OPEN_MAX,
  NUKO_BOT_GOALS_SETTLED_KEPT,
  NukoBotGoalDue,
  type NukoBotGoal,
  nukoBotGoalsAfter,
  nukoBotGoalsInOrder,
  nukoBotGoalsRefusal,
} from "./botGoals.ts";

const goal = (id: string, fields: Partial<NukoBotGoal> = {}): NukoBotGoal => ({
  id,
  text: `Goal ${id}`,
  priority: "normal",
  state: "open",
  setBy: "owner",
  createdAt: "2026-11-30T10:00:00.000Z",
  changedAt: "2026-11-30T10:00:00.000Z",
  ...fields,
});

describe("nukoBotGoalsInOrder", () => {
  it("puts open goals first by priority, due date and age, then the latest settled", () => {
    const ordered = nukoBotGoalsInOrder([
      goal("done-old", { state: "done", changedAt: "2026-11-30T11:00:00.000Z" }),
      goal("low", { priority: "low" }),
      goal("normal-undated", { createdAt: "2026-11-29T10:00:00.000Z" }),
      goal("normal-later", { due: "2026-12-10" }),
      goal("normal-sooner", { due: "2026-12-01" }),
      goal("high", { priority: "high" }),
      goal("dropped-new", { state: "dropped", changedAt: "2026-11-30T12:00:00.000Z" }),
    ]);
    expect(ordered.map((e) => e.id)).toEqual([
      "high",
      "normal-sooner",
      "normal-later",
      "normal-undated",
      "low",
      "dropped-new",
      "done-old",
    ]);
  });
});

describe("nukoBotGoalsAfter", () => {
  it("patches fields, clears due/criteria/waitingOn on settle, ignores missing remove, and caps settled", () => {
    const before = [
      goal("a", {
        due: "2026-12-01",
        criteria: "Zero flaky runs",
        verifyCommand: "vp test run heartbeat.test.ts",
        cadence: "active",
        waitingOn: "CI run #42",
      }),
      goal("b"),
    ];
    const updated = nukoBotGoalsAfter(before, {
      change: {
        id: "a",
        due: null,
        criteria: null,
        verifyCommand: "vp run check:changed",
        cadence: "heartbeat",
        changedAt: "2026-11-30T11:00:00.000Z",
      },
    });
    expect(updated[0]).toEqual({
      ...goal("a"),
      verifyCommand: "vp run check:changed",
      cadence: "heartbeat",
      waitingOn: "CI run #42",
      revision: 1,
      changedAt: "2026-11-30T11:00:00.000Z",
    });
    expect(updated[1]).toBe(before[1]);
    expect(nukoBotGoalsAfter(before, { remove: "missing" })).toEqual(before);

    const settled = nukoBotGoalsAfter(updated, {
      change: { id: "a", state: "done", changedAt: "2026-11-30T12:00:00.000Z" },
    });
    expect(settled[0]).toMatchObject({ state: "done", revision: 2 });
    expect(settled[0]?.waitingOn).toBeUndefined();

    const manySettled = Array.from({ length: NUKO_BOT_GOALS_SETTLED_KEPT + 2 }, (_, i) =>
      goal(`s${i}`, { state: "done", changedAt: `2026-11-30T1${i}:00:00.000Z` }),
    );
    expect(nukoBotGoalsAfter([goal("open"), ...manySettled], {}).map((e) => e.id)).toEqual([
      "open",
      "s2",
      "s3",
      "s4",
      "s5",
      "s6",
    ]);
  });
});

describe("nukoBotGoalsRefusal", () => {
  it("enforces uniqueness, caps, settled blockers, and optimistic revision/blocker checks", () => {
    const full = Array.from({ length: NUKO_BOT_GOALS_OPEN_MAX }, (_, i) => goal(`g${i}`));
    const ts = "2026-11-30T12:00:00.000Z";
    expect(nukoBotGoalsRefusal([goal("a")], { add: goal("a") })).toContain("already exists");
    expect(nukoBotGoalsRefusal([], { remove: "a" })).toBe("No goal a.");
    expect(
      nukoBotGoalsRefusal([goal("a", { state: "done" })], {
        add: goal("b"),
        change: { id: "a", state: "open", changedAt: ts },
      }),
    ).toBe("Change one goal at a time.");
    expect(nukoBotGoalsRefusal(full, { add: goal("new") })).toContain("open goals");
    expect(
      nukoBotGoalsRefusal([...full, goal("done", { state: "done" })], {
        change: { id: "done", state: "open", changedAt: ts },
      }),
    ).toContain("open goals");
    expect(
      nukoBotGoalsRefusal(full, { change: { id: "g0", state: "done", changedAt: ts } }),
    ).toBeNull();
    expect(
      nukoBotGoalsRefusal([], { add: goal("s", { state: "done", waitingOn: "review" }) }),
    ).toContain("waitingOn");

    const blockerChange = {
      change: { id: "a", waitingOn: null, expectedWaitingOn: "older blocker", changedAt: ts },
    };
    const blocked = [goal("a", { waitingOn: "newer blocker" })];
    expect(nukoBotGoalsRefusal(blocked, blockerChange)).toContain("blocker changed");
    expect(nukoBotGoalsAfter(blocked, blockerChange)[0]?.waitingOn).toBe("newer blocker");

    // Re-adding the same blocker at the same timestamp advances revision; stale expectedRevision is rejected.
    const sameTs = "2026-11-30T10:00:00.000Z";
    const cleared = nukoBotGoalsAfter([goal("a", { waitingOn: "Review", changedAt: sameTs })], {
      change: { id: "a", waitingOn: null, changedAt: sameTs },
    });
    const replaced = nukoBotGoalsAfter(cleared, {
      change: { id: "a", waitingOn: "Review", changedAt: sameTs },
    });
    const staleRev = {
      change: {
        id: "a",
        waitingOn: null,
        expectedWaitingOn: "Review",
        expectedRevision: 0,
        changedAt: ts,
      },
    };
    expect(replaced[0]?.revision).toBe(2);
    expect(nukoBotGoalsRefusal(replaced, staleRev)).toContain("goal changed");
    expect(nukoBotGoalsAfter(replaced, staleRev)[0]?.waitingOn).toBe("Review");
  });
});

describe("NukoBotGoalDue", () => {
  it("accepts only days that exist", () => {
    const valid = Schema.is(NukoBotGoalDue);
    expect(valid("2028-02-29")).toBe(true);
    expect(valid("2026-04-31")).toBe(false);
    expect(valid("2026-12-5")).toBe(false);
  });
});
