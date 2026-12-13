import { describe, expect, it } from "@effect/vitest";

import { NUKO_LEGACY_SERVICE_ACCOUNTS_BODY } from "../ownerMigration.ts";
import { parseServiceAccountMappings } from "../serviceAccounts.ts";
import { accountsMatch, canonicalAccountName, evaluateMemoryScope } from "./scope.ts";

const fresh = parseServiceAccountMappings("");
const acme =
  parseServiceAccountMappings(`| Service | Account | Machine | Browser / Profile | Notes |
| --- | --- | --- | --- | --- |
| Clerk | Acme Labs (AL) | laptop | Work | |`);
// S1 owns the legacy body; these names change together with it.
const legacy = parseServiceAccountMappings(NUKO_LEGACY_SERVICE_ACCOUNTS_BODY);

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

  it("the legacy note keeps its account aliases", () => {
    const mwaRule = "[Scope: service=Clerk; account=Miami Web AI (MWA)] Open Clerk in Ardia.";
    expect(evaluateMemoryScope(mwaRule, "Check Clerk for MWA", legacy).status).toBe("in_scope");
    expect(evaluateMemoryScope(mwaRule, "Check Clerk in Miami Web AI", legacy).status).toBe(
      "in_scope",
    );
    expect(evaluateMemoryScope(mwaRule, "Check Clerk in the JWC account", legacy).status).toBe(
      "out_of_scope",
    );
    expect(accountsMatch("Jesus Worship Center", "JWC", legacy)).toBe(true);
    expect(canonicalAccountName("miami web ai", legacy)).toBe("Miami Web AI (MWA)");
    expect(canonicalAccountName("mwa", legacy)).toBe("MWA");
  });
});
