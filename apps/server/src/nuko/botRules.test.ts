import { describe, expect, it } from "vite-plus/test";

import { BotToolkit } from "../mcp/toolkits/bot/tools.ts";
import { NUKO_BOT_RULES } from "./botRules.ts";
import { BotMemoryToolkit } from "./memory/tools.ts";
import { RoutineToolkit } from "./routines/tools.ts";

describe("Nuko bot rules", () => {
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
