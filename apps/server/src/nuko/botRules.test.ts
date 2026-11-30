import { describe, expect, it, vi } from "vite-plus/test";

import { BotToolkit } from "../mcp/toolkits/bot/tools.ts";
import { nukoBotRules, NUKO_BOT_RULES } from "./botRules.ts";
import { BotMemoryToolkit } from "./memory/tools.ts";
import { RoutineToolkit } from "./routines/tools.ts";

describe("Nuko bot rules", () => {
  it("only describes 1Password access when the server has a service account token", () => {
    try {
      vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", undefined);
      expect(nukoBotRules("")).not.toContain("1Password");
      vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "fixture-account");
      expect(nukoBotRules("")).toContain("secrets on t3_bot_run");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("names only Bot tools that exist, so an upstream rename cannot leave a dead name", () => {
    const tools = {
      ...BotToolkit.tools,
      ...BotMemoryToolkit.tools,
      ...RoutineToolkit.tools,
    };
    const named = new Set(NUKO_BOT_RULES.match(/t3_bot_[a-z_]+/gu));
    expect([...named].filter((name) => !(name in tools))).toEqual([]);
  });
});
