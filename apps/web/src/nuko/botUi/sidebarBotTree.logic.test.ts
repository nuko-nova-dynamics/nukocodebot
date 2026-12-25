import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { nukoSidebarBotTree, nukoTreeGuides } from "./sidebarBotTree.logic";

const bot = (env: string, id: string, config: { chief?: true; reportsTo?: string } = {}) => ({
  environmentId: EnvironmentId.make(env),
  id: ThreadId.make(id),
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  botConfig: {
    ...(config.chief ? { chief: true as const } : {}),
    ...(config.reportsTo ? { reportsTo: ThreadId.make(config.reportsTo) } : {}),
  },
});

describe("nukoSidebarBotTree", () => {
  it("lifts only the chief's own reports; another machine's tree keeps its depths", () => {
    const tree = nukoSidebarBotTree([
      bot("mac", "chief", { chief: true }),
      bot("mac", "sitter", { reportsTo: "chief" }),
      bot("mac", "egg", { reportsTo: "sitter" }),
      bot("vps", "manager"),
      bot("vps", "helper", { reportsTo: "manager" }),
    ] as never);
    expect(tree.map(({ bot, depth }) => [bot.id, depth])).toEqual([
      ["chief", 0],
      ["sitter", 0],
      ["egg", 1],
      ["manager", 0],
      ["helper", 1],
    ]);
  });
});

describe("nukoTreeGuides", () => {
  it("runs a level's line on only while a sibling below still reports to the same Bot", () => {
    // chief, its two reports, the first with a report of its own, then another top Bot.
    const guides = nukoTreeGuides([0, 1, 2, 1, 0]);
    expect(guides.map((guide) => [guide.continues, guide.hasReports])).toEqual([
      [[], true],
      [[true], true],
      [[true, false], false],
      [[false], false],
      [[], false],
    ]);
  });
});
