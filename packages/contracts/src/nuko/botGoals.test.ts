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
      changedAt: "2026-11-30T12:00:00.000Z",
    });
    expect(after[1]).toBe(before[1]);
    expect(nukoBotGoalsAfter(before, { remove: "missing" })).toEqual(before);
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
