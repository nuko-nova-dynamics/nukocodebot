import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nukoSidebarBotTree } from "./sidebarBotTree.logic";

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
    expect(tree.map(({ bot, depth, tile }) => [bot.id, depth, tile])).toEqual([
      ["chief", 0, true],
      ["sitter", 0, false],
      ["egg", 1, false],
      ["manager", 0, false],
      ["helper", 1, false],
    ]);
  });
});
