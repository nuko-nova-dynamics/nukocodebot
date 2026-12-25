import type { NukoNamedChainBot } from "@t3tools/contracts/nuko";
import type { NukoBotGoal } from "@t3tools/contracts/nuko/botGoals";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { nukoMemoryReadGoals } from "./botGoals.ts";
import { nukoBotGoalToolEdit } from "./botGoalsTool.ts";
import { swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const at = "2026-11-30T12:00:00.000Z";
const ownerGoal: NukoBotGoal = {
  id: "g1",
  text: "Keep the release notes current",
  priority: "normal",
  state: "open",
  setBy: "owner",
  createdAt: "2026-11-29T12:00:00.000Z",
  changedAt: "2026-11-29T12:00:00.000Z",
};
const edit = (params: Parameters<typeof nukoBotGoalToolEdit>[0]["params"], byOwner: boolean) =>
  nukoBotGoalToolEdit({ params, goals: [ownerGoal], byOwner, at, newId: "new1" });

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
        setBy: "owner",
        createdAt: at,
        changedAt: at,
      },
    });
    const own = edit({ action: "add", text: "Tidy notes", priority: "low" }, false);
    expect(typeof own === "object" && own.addGoal?.setBy).toBe("bot");
    const mixed = nukoBotGoalToolEdit({
      params: { action: "add", text: "Tidy notes" },
      goals: [],
      byOwner: false,
      mixed: true,
      at,
      newId: "new2",
    });
    expect(mixed).toContain("cannot tell who set the goal");
  });

  it("lets a turn Alex did not start complete his goal but not change or drop it", () => {
    expect(edit({ action: "complete", goalId: "g1" }, false)).toEqual({
      changeGoal: { id: "g1", state: "done", changedAt: at },
    });
    expect(edit({ action: "update", goalId: "g1", state: "dropped" }, false)).toContain(
      "Alex set this goal",
    );
    expect(edit({ action: "update", goalId: "g1", priority: "high" }, true)).toEqual({
      changeGoal: { id: "g1", priority: "high", changedAt: at },
    });
  });

  it("removes a settled goal, refusing an open one or an unknown id", () => {
    const done: NukoBotGoal = { ...ownerGoal, id: "g2", state: "done", setBy: "bot" };
    const goals = [ownerGoal, done];
    const remove = (goalId: string) =>
      nukoBotGoalToolEdit({
        params: { action: "remove", goalId },
        goals,
        byOwner: false,
        at,
        newId: "new1",
      });
    expect(remove("g2")).toEqual({ removeGoal: "g2" });
    expect(remove("g1")).toContain("Complete or drop it first");
    expect(remove("nope")).toContain("No goal nope");
  });

  it("removes a goal Alex set only in a turn his own message started", () => {
    const dropped: NukoBotGoal = { ...ownerGoal, state: "dropped" };
    const remove = (byOwner: boolean) =>
      nukoBotGoalToolEdit({
        params: { action: "remove", goalId: "g1" },
        goals: [dropped],
        byOwner,
        at,
        newId: "new1",
      });
    expect(remove(false)).toContain("Alex set this goal");
    expect(remove(true)).toEqual({ removeGoal: "g1" });
  });

  it("names the owner who set a goal in its refusals", () => {
    swapNukoOwner({ name: "Sam", pronouns: "they" });
    expect(edit({ action: "update", goalId: "g1", state: "dropped" }, false)).toBe(
      "Sam set this goal, so only a turn their own message started can change, drop or reopen it. You may complete it once it is met.",
    );
    const mixed = nukoBotGoalToolEdit({
      params: { action: "add", text: "Tidy notes" },
      goals: [],
      byOwner: false,
      mixed: true,
      at,
      newId: "new2",
    });
    expect(mixed).toBe(
      "This turn holds Sam's message and another thread's, so it cannot tell who set the goal. Ask Sam to add it on your page or in a message of their own.",
    );
  });

  it("refuses secrets in goal fields and credential paths in verifyCommand", () => {
    expect(
      edit({ action: "add", text: "Rotate token ghp_abcdefghijklmnop1234567890" }, true),
    ).toContain("secret values");
    expect(
      edit({ action: "add", text: "Audit keys", waitingOn: "password=supersecret123" }, true),
    ).toContain("secret values");
    expect(
      edit({ action: "add", text: "Check auth", verifyCommand: "cat ~/.ssh/id_rsa" }, true),
    ).toContain("verifyCommand");
    expect(
      nukoBotGoalToolEdit({
        params: {
          action: "add",
          text: "Check cookies",
          verifyCommand: "sqlite3 /srv/custom/server-browser/profiles/bot-1/Default/Cookies .dump",
        },
        goals: [ownerGoal],
        byOwner: true,
        at,
        newId: "b5",
        protectedPaths: ["/srv/custom/secrets", "/srv/custom/server-browser"],
      }),
    ).toContain("verifyCommand");
    const benign = edit({ action: "add", text: "Audit .env files across repos" }, true);
    expect(typeof benign).toBe("object");
  });

  it("shows a manager the open goals of every Bot below it, and no one else's", () => {
    const mkGoal = (id: string, state: NukoBotGoal["state"] = "open"): NukoBotGoal => ({
      ...ownerGoal,
      id,
      text: `Goal ${id}`,
      state,
    });
    const mkBot = (
      id: string,
      config: { chief?: true; reportsTo?: string; goals?: NukoBotGoal[] },
    ): NukoNamedChainBot => ({
      id,
      name: id,
      lineage: { parentThreadId: null },
      botConfig: config,
    });
    const nico = mkBot("nico", { chief: true, goals: [mkGoal("n1"), mkGoal("n0", "done")] });
    const ada = mkBot("ada", { reportsTo: "nico", goals: [mkGoal("a1"), mkGoal("a2", "dropped")] });
    const bea = mkBot("bea", { reportsTo: "ada", goals: [mkGoal("b1")] });
    const cy = mkBot("cy", { reportsTo: "nico", goals: [mkGoal("c1")] });
    const roster = [nico, ada, bea, cy];
    expect(nukoMemoryReadGoals(ada, roster)).toEqual({
      goals: [mkGoal("a1"), mkGoal("a2", "dropped")],
      reportsGoals: [{ threadId: "bea", name: "bea", goals: [mkGoal("b1")] }],
    });
    expect(nukoMemoryReadGoals(nico, roster).reportsGoals?.map((entry) => entry.threadId)).toEqual([
      "ada",
      "bea",
      "cy",
    ]);
    expect(nukoMemoryReadGoals(bea, roster)).toEqual({ goals: [mkGoal("b1")] });
  });
});
