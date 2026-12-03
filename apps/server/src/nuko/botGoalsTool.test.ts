import type { NukoBotGoal } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotGoalToolEdit } from "./botGoalsTool.ts";

const at = "2026-11-30T12:00:00.000Z";
const julioGoal: NukoBotGoal = {
  id: "g1",
  text: "Keep the release notes current",
  priority: "normal",
  state: "open",
  setBy: "julio",
  createdAt: "2026-11-29T12:00:00.000Z",
  changedAt: "2026-11-29T12:00:00.000Z",
};
const edit = (params: Parameters<typeof nukoBotGoalToolEdit>[0]["params"], byJulio: boolean) =>
  nukoBotGoalToolEdit({ params, goals: [julioGoal], byJulio, at, newId: "new1" });

describe("nukoBotGoalToolEdit", () => {
  it("records who set a new goal from who started the turn", () => {
    const asked = edit({ action: "add", text: "Ship the heartbeat", due: "2026-12-05" }, true);
    expect(asked).toEqual({
      addGoal: {
        id: "new1",
        text: "Ship the heartbeat",
        priority: "normal",
        due: "2026-12-05",
        state: "open",
        setBy: "julio",
        createdAt: at,
        changedAt: at,
      },
    });
    const own = edit({ action: "add", text: "Tidy notes", priority: "low" }, false);
    expect(typeof own === "object" && own.addGoal?.setBy).toBe("bot");
    const mixed = nukoBotGoalToolEdit({
      params: { action: "add", text: "Tidy notes" },
      goals: [],
      byJulio: false,
      mixed: true,
      at,
      newId: "new2",
    });
    expect(mixed).toContain("cannot tell who set the goal");
  });

  it("lets a turn Julio did not start complete his goal but not change or drop it", () => {
    expect(edit({ action: "complete", goalId: "g1" }, false)).toEqual({
      changeGoal: { id: "g1", state: "done", changedAt: at },
    });
    expect(edit({ action: "update", goalId: "g1", state: "dropped" }, false)).toContain(
      "Julio set this goal",
    );
    expect(edit({ action: "update", goalId: "g1", priority: "high" }, true)).toEqual({
      changeGoal: { id: "g1", priority: "high", changedAt: at },
    });
  });

  it("removes a settled goal, refusing an open one or an unknown id", () => {
    const done: NukoBotGoal = { ...julioGoal, id: "g2", state: "done", setBy: "bot" };
    const goals = [julioGoal, done];
    const remove = (goalId: string) =>
      nukoBotGoalToolEdit({
        params: { action: "remove", goalId },
        goals,
        byJulio: false,
        at,
        newId: "new1",
      });
    expect(remove("g2")).toEqual({ removeGoal: "g2" });
    expect(remove("g1")).toContain("Complete or drop it first");
    expect(remove("nope")).toContain("No goal nope");
  });

  it("removes a goal Julio set only in a turn his own message started", () => {
    const dropped: NukoBotGoal = { ...julioGoal, state: "dropped" };
    const remove = (byJulio: boolean) =>
      nukoBotGoalToolEdit({
        params: { action: "remove", goalId: "g1" },
        goals: [dropped],
        byJulio,
        at,
        newId: "new1",
      });
    expect(remove(false)).toContain("Julio set this goal");
    expect(remove(true)).toEqual({ removeGoal: "g1" });
  });

  it("refuses an update that names no goal or changes nothing", () => {
    expect(edit({ action: "complete" }, true)).toContain("goalId");
    expect(edit({ action: "complete", goalId: "nope" }, true)).toContain("No goal nope");
    expect(edit({ action: "update", goalId: "g1" }, true)).toContain("Say what to change");
  });
});
