import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  NUKO_BOT_GOALS_OPEN_MAX,
  NUKO_BOT_GOALS_SETTLED_KEPT,
  NukoBotGoalDue,
  NukoBotGoalVerifyCommand,
  type NukoBotGoal,
  nukoBotGoalsAfter,
  nukoBotGoalsInOrder,
  nukoBotGoalsListRefusal,
  nukoBotGoalsRefusal,
} from "./botGoals.ts";

const goal = (id: string, fields: Partial<NukoBotGoal> = {}): NukoBotGoal => ({
  id,
  text: `Goal ${id}`,
  priority: "normal",
  state: "open",
  setBy: "julio",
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
    expect(ordered.map((entry) => entry.id)).toEqual([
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
  it("changes only the named fields, clears a due date with null, and ignores a missing goal", () => {
    const before = [goal("a", { due: "2026-12-01" }), goal("b")];
    const after = nukoBotGoalsAfter(before, {
      change: { id: "a", due: null, state: "done", changedAt: "2026-11-30T12:00:00.000Z" },
    });
    expect(after[0]).toEqual({
      ...goal("a"),
      state: "done",
      revision: 1,
      changedAt: "2026-11-30T12:00:00.000Z",
    });
    expect(after[1]).toBe(before[1]);
    expect(nukoBotGoalsAfter(before, { remove: "missing" })).toEqual(before);
  });

  it("updates and clears criteria, verifyCommand, cadence, and waitingOn, and drops waitingOn when settled", () => {
    const before = [
      goal("a", {
        criteria: "Zero flaky runs",
        verifyCommand: "vp test run heartbeat.test.ts",
        cadence: "active",
        waitingOn: "CI run #42",
      }),
    ];
    const cleared = nukoBotGoalsAfter(before, {
      change: {
        id: "a",
        criteria: null,
        verifyCommand: "vp run check:changed",
        cadence: "heartbeat",
        changedAt: "2026-11-30T11:00:00.000Z",
      },
    });
    expect(cleared[0]).toEqual({
      ...goal("a"),
      verifyCommand: "vp run check:changed",
      cadence: "heartbeat",
      waitingOn: "CI run #42",
      revision: 1,
      changedAt: "2026-11-30T11:00:00.000Z",
    });

    const settled = nukoBotGoalsAfter(cleared, {
      change: { id: "a", state: "done", changedAt: "2026-11-30T12:00:00.000Z" },
    });
    expect(settled[0]).toEqual({
      ...goal("a"),
      state: "done",
      verifyCommand: "vp run check:changed",
      cadence: "heartbeat",
      revision: 2,
      changedAt: "2026-11-30T12:00:00.000Z",
    });
    expect(settled[0]?.waitingOn).toBeUndefined();
  });

  it("keeps every open goal and only the newest settled ones", () => {
    const settled = Array.from({ length: NUKO_BOT_GOALS_SETTLED_KEPT + 2 }, (_, index) =>
      goal(`s${index}`, {
        state: "done",
        changedAt: `2026-11-30T1${index}:00:00.000Z`,
      }),
    );
    const after = nukoBotGoalsAfter([goal("open"), ...settled], {});
    expect(after.map((entry) => entry.id)).toEqual(["open", "s2", "s3", "s4", "s5", "s6"]);
  });
});

describe("nukoBotGoalsRefusal", () => {
  it("refuses a duplicate id, an unknown goal, and an open goal past the limit", () => {
    const full = Array.from({ length: NUKO_BOT_GOALS_OPEN_MAX }, (_, index) => goal(`g${index}`));
    expect(nukoBotGoalsRefusal([goal("a")], { add: goal("a") })).toContain("already exists");
    expect(nukoBotGoalsRefusal([], { remove: "a" })).toBe("No goal a.");
    expect(
      nukoBotGoalsRefusal([goal("a", { state: "done" })], {
        add: goal("b"),
        change: { id: "a", state: "open", changedAt: "2026-11-30T12:00:00.000Z" },
      }),
    ).toBe("Change one goal at a time.");
    expect(nukoBotGoalsRefusal(full, { add: goal("new") })).toContain("open goals");
    expect(
      nukoBotGoalsRefusal([...full, goal("done", { state: "done" })], {
        change: { id: "done", state: "open", changedAt: "2026-11-30T12:00:00.000Z" },
      }),
    ).toContain("open goals");
    expect(
      nukoBotGoalsRefusal(full, {
        change: { id: "g0", state: "done", changedAt: "2026-11-30T12:00:00.000Z" },
      }),
    ).toBeNull();
    expect(
      nukoBotGoalsRefusal([], {
        add: goal("s", { state: "done", waitingOn: "review" }),
      }),
    ).toContain("waitingOn");
    expect(
      nukoBotGoalsRefusal([goal("a", { waitingOn: "newer blocker" })], {
        change: {
          id: "a",
          waitingOn: null,
          expectedWaitingOn: "older blocker",
          changedAt: "2026-11-30T12:00:00.000Z",
        },
      }),
    ).toContain("blocker changed");
    // Clearing and re-adding the same blocker text with the exact same timestamp advances revision.
    const sameTs = "2026-11-30T10:00:00.000Z";
    const clearedSameTs = nukoBotGoalsAfter(
      [goal("a", { waitingOn: "Review", changedAt: sameTs })],
      {
        change: { id: "a", waitingOn: null, changedAt: sameTs },
      },
    );
    const replacedSameTs = nukoBotGoalsAfter(clearedSameTs, {
      change: { id: "a", waitingOn: "Review", changedAt: sameTs },
    });
    expect(replacedSameTs[0]?.revision).toBe(2);
    expect(
      nukoBotGoalsRefusal(replacedSameTs, {
        change: {
          id: "a",
          waitingOn: null,
          expectedWaitingOn: "Review",
          expectedRevision: 0,
          changedAt: "2026-11-30T12:00:00.000Z",
        },
      }),
    ).toContain("goal changed");
    expect(
      nukoBotGoalsAfter(replacedSameTs, {
        change: {
          id: "a",
          waitingOn: null,
          expectedWaitingOn: "Review",
          expectedRevision: 0,
          changedAt: "2026-11-30T12:00:00.000Z",
        },
      })[0]?.waitingOn,
    ).toBe("Review");
    expect(
      nukoBotGoalsAfter([goal("a", { waitingOn: "newer blocker" })], {
        change: {
          id: "a",
          waitingOn: null,
          expectedWaitingOn: "older blocker",
          changedAt: "2026-11-30T12:00:00.000Z",
        },
      })[0]?.waitingOn,
    ).toBe("newer blocker");
  });

  it("refuses duplicate IDs, over-cap open lists, and settled blockers in initial goal lists", () => {
    expect(nukoBotGoalsListRefusal([goal("a"), goal("a")])).toContain("already exists");
    expect(
      nukoBotGoalsListRefusal(
        Array.from({ length: NUKO_BOT_GOALS_OPEN_MAX + 1 }, (_, index) => goal(`g${index}`)),
      ),
    ).toContain("open goals");
    expect(
      nukoBotGoalsListRefusal(
        Array.from({ length: NUKO_BOT_GOALS_SETTLED_KEPT + 1 }, (_, index) =>
          goal(`s${index}`, { state: "done" }),
        ),
      ),
    ).toContain("settled goals");
    expect(nukoBotGoalsListRefusal([goal("s", { state: "done", waitingOn: "x" })])).toContain(
      "waitingOn",
    );
    expect(nukoBotGoalsListRefusal([goal("a", { revision: Number.MAX_SAFE_INTEGER })])).toContain(
      "revision",
    );
    expect(nukoBotGoalsRefusal([], { add: goal("a", { revision: 1 }) })).toContain("revision");
    expect(
      nukoBotGoalsAfter([], { add: goal("a", { revision: Number.MAX_SAFE_INTEGER }) })[0]?.revision,
    ).toBeUndefined();
    expect(nukoBotGoalsListRefusal([goal("a"), goal("b", { state: "done" })])).toBeNull();
  });

  it("preserves edge whitespace in NukoBotGoalVerifyCommand while rejecting blank strings", () => {
    const decode = Schema.decodeUnknownSync(NukoBotGoalVerifyCommand);
    expect(decode("printf %s foo\\ ")).toBe("printf %s foo\\ ");
    expect(() => decode("   ")).toThrow();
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
