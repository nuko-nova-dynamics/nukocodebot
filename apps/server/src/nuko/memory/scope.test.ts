import { describe, expect, it } from "@effect/vitest";

import { parseServiceAccountMappings } from "../serviceAccounts.ts";
import { accountsMatch, canonicalAccountName, evaluateMemoryScope } from "./scope.ts";
import { TEST_SERVICE_ACCOUNTS_BODY } from "./serviceAccounts.testkit.ts";

const fresh = parseServiceAccountMappings("");
const acme =
  parseServiceAccountMappings(`| Service | Account | Machine | Browser / Profile | Notes |
| --- | --- | --- | --- | --- |
| Clerk | Acme Labs (AL) | laptop | Work | |`);
const filled = parseServiceAccountMappings(TEST_SERVICE_ACCOUNTS_BODY);

describe("account aliases come from the service-accounts map", () => {
  it("a fresh install knows no named accounts, so ES leaves an Acme-scoped memory alone", () => {
    const acmeRule = "[Scope: service=Clerk; account=Acme] Open Clerk in the Work profile.";
    expect(evaluateMemoryScope(acmeRule, "Check Clerk for ES", fresh).status).not.toBe(
      "out_of_scope",
    );
    expect(evaluateMemoryScope(acmeRule, "Check Clerk in Example Studio", fresh).status).not.toBe(
      "out_of_scope",
    );
    expect(accountsMatch("Example Studio", "ES", fresh)).toBe(false);
  });

  it("an account cell like 'Acme Labs (AL)' yields both names", () => {
    const alRule = "[Scope: service=Clerk; account=AL] Open Clerk in the Work profile.";
    expect(accountsMatch("Acme Labs", "AL", acme)).toBe(true);
    expect(evaluateMemoryScope(alRule, "Check Clerk in Acme Labs", acme).status).toBe("in_scope");
    expect(canonicalAccountName("acme labs", acme)).toBe("Acme Labs (AL)");
  });

  it("a filled-in note keeps its account aliases apart", () => {
    const esRule = "[Scope: service=Clerk; account=Example Studio (ES)] Open Clerk in Ardia.";
    expect(evaluateMemoryScope(esRule, "Check Clerk for ES", filled).status).toBe("in_scope");
    expect(evaluateMemoryScope(esRule, "Check Clerk in Example Studio", filled).status).toBe(
      "in_scope",
    );
    expect(
      evaluateMemoryScope(esRule, "Check Clerk in the ops@example.com account", filled).status,
    ).toBe("out_of_scope");
    expect(accountsMatch("Example Studio", "ES", filled)).toBe(true);
    expect(canonicalAccountName("example studio", filled)).toBe("Example Studio (ES)");
    expect(canonicalAccountName("es", filled)).toBe("ES");
  });
});
