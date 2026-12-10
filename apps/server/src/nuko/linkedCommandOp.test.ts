import { expect, it } from "@effect/vitest";

import { nukoSecretsVault } from "./linkedCommandOp.ts";

it("reads a Bot's secrets from Agent Secrets unless NUKO_SECRETS_VAULT names another vault", () => {
  expect(nukoSecretsVault({})).toBe("Agent Secrets");
  expect(nukoSecretsVault({ NUKO_SECRETS_VAULT: "  " })).toBe("Agent Secrets");
  expect(nukoSecretsVault({ NUKO_SECRETS_VAULT: " Team Bots " })).toBe("Team Bots");
});
