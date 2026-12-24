import { expect, it } from "@effect/vitest";

import { dropMemoryEnv } from "./memoryEnv.ts";

it("drops Hindsight, Honcho and Graphiti settings and keeps other settings", () => {
  const env = {
    NUKO_HINDSIGHT_URL: "https://memory.example:8889",
    NUKO_HINDSIGHT_SHARED_BANK: "owner-shared",
    NUKO_HONCHO_URL: "https://memory.example:8001",
    NUKO_HONCHO_API_KEY: "honcho-key",
    NUKO_GRAPHITI_URL: "https://memory.example:8002",
    NUKO_GRAPHITI_API_KEY: "graphiti-key",
    NUKO_APNS_KEY_ID: "kept",
    PATH: "/usr/bin",
  };

  dropMemoryEnv(env);

  expect(env).toEqual({ NUKO_APNS_KEY_ID: "kept", PATH: "/usr/bin" });
});
