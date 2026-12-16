import { describe, expect, it } from "@effect/vitest";

import { createDevServerLaunch } from "./dev.ts";

describe("dev server launcher", () => {
  it("drops inherited memory settings from a direct launch", () => {
    const sourceEnv = {
      NUKO_HINDSIGHT_URL: "https://memory.example:8889",
      NUKO_HINDSIGHT_SHARED_BANK: "owner-shared",
      NUKO_HONCHO_URL: "https://memory.example:8001",
      NUKO_HONCHO_API_KEY: "honcho-key",
      NUKO_GRAPHITI_URL: "https://memory.example:8002",
      NUKO_GRAPHITI_API_KEY: "graphiti-key",
      NUKO_APNS_KEY_ID: "kept",
    };

    const launch = createDevServerLaunch(["--inspect"], sourceEnv);

    expect(launch.serverArgs).toEqual(["--inspect"]);
    expect(launch.env).toEqual({ NUKO_APNS_KEY_ID: "kept" });
    expect(sourceEnv.NUKO_HINDSIGHT_URL).toBe("https://memory.example:8889");
  });

  it("keeps memory settings when launched with --memory", () => {
    const launch = createDevServerLaunch(["--memory", "--inspect"], {
      NUKO_HINDSIGHT_URL: "https://memory.example:8889",
      T3CODE_DEV_MEMORY: "0",
    });

    expect(launch.serverArgs).toEqual(["--inspect"]);
    expect(launch.env.NUKO_HINDSIGHT_URL).toBe("https://memory.example:8889");
  });

  it("keeps memory settings when launched with T3CODE_DEV_MEMORY=1", () => {
    const launch = createDevServerLaunch([], {
      NUKO_HONCHO_URL: "https://memory.example:8001",
      T3CODE_DEV_MEMORY: "1",
    });

    expect(launch.env.NUKO_HONCHO_URL).toBe("https://memory.example:8001");
    expect(launch.env.T3CODE_DEV_MEMORY).toBe("1");
  });
});
