import type { NukoBotGoal, NukoNamedChainBot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nukoMemoryReadGoals } from "./botGoals.ts";

const goal = (id: string, state: NukoBotGoal["state"] = "open"): NukoBotGoal => ({
  id,
  text: `Goal ${id}`,
  priority: "normal",
  state,
  setBy: "julio",
  createdAt: "2026-11-30T10:00:00.000Z",
  changedAt: "2026-11-30T10:00:00.000Z",
});

const bot = (
  id: string,
  config: { chief?: true; reportsTo?: string; goals?: NukoBotGoal[] },
): NukoNamedChainBot => ({
  id,
  name: id,
  lineage: { parentThreadId: null },
  botConfig: config,
});

describe("nukoMemoryReadGoals", () => {
  const nico = bot("nico", { chief: true, goals: [goal("n1"), goal("n0", "done")] });
  const ada = bot("ada", { reportsTo: "nico", goals: [goal("a1"), goal("a2", "dropped")] });
  const bea = bot("bea", { reportsTo: "ada", goals: [goal("b1")] });
  const cy = bot("cy", { reportsTo: "nico", goals: [goal("c1")] });
  const roster = [nico, ada, bea, cy];

  it("shows a manager the open goals of every Bot below it, and no one else's", () => {
    expect(nukoMemoryReadGoals(ada, roster)).toEqual({
      goals: [goal("a1"), goal("a2", "dropped")],
      reportsGoals: [{ threadId: "bea", name: "bea", goals: [goal("b1")] }],
    });
    expect(nukoMemoryReadGoals(nico, roster).reportsGoals?.map((entry) => entry.threadId)).toEqual([
      "ada",
      "bea",
      "cy",
    ]);
    expect(nukoMemoryReadGoals(bea, roster)).toEqual({ goals: [goal("b1")] });
  });
});
