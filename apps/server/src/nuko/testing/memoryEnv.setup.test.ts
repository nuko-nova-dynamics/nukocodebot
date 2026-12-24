import { expect, it } from "@effect/vitest";

import { dropMemoryEnv } from "./memoryEnv.setup.ts";

it("keeps a test away from the memory engines the agent's environment names", () => {
  const env = {
    NUKO_HINDSIGHT_URL: "https://memory.example:8889",
    NUKO_HINDSIGHT_SHARED_BANK: "owner-shared",
    NUKO_HONCHO_URL: "https://memory.example:8001",
    NUKO_HONCHO_API_KEY: "key",
    NUKO_HONCHO_WORKSPACE: "owner",
    NUKO_GRAPHITI_URL: "https://memory.example:8002",
    NUKO_GRAPHITI_API_KEY: "key",
    NUKO_APNS_KEY_ID: "kept",
  };
  dropMemoryEnv(env);
  expect(env).toEqual({ NUKO_APNS_KEY_ID: "kept" });
});
