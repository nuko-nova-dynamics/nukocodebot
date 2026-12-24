import { describe, expect, it } from "vite-plus/test";

import { decide, readWorkspace } from "../../.github/scripts/ci-changes.cjs";
import { runsInCiTestJobs } from "./ci-test-jobs.ts";

const packages = readWorkspace();
const leftToCi = (changed: ReadonlyArray<string>, tests: ReadonlyArray<string>) =>
  tests.filter(runsInCiTestJobs(packages, decide([...changed], packages, false).outputs));

const SERVER = "apps/server/src/server.test.ts";
const WEB = "apps/web/src/router.test.ts";
const CONTRACTS = "packages/contracts/src/settings.test.ts";
const RELAY = "infra/relay/src/worker.test.ts";

describe("tests left to ci.yml", () => {
  it("leaves out only the packages whose job runs for the change", () => {
    expect(leftToCi(["apps/web/src/router.ts"], [SERVER, WEB, CONTRACTS, RELAY])).toEqual([WEB]);
    expect(leftToCi(["package.json"], [SERVER, WEB, CONTRACTS, RELAY])).toEqual([
      SERVER,
      WEB,
      CONTRACTS,
      RELAY,
    ]);
  });

  it("keeps the tests of a listed package's neighbours and of a skipped job", () => {
    const outputs = {
      test: true,
      test_packages: "@t3tools/contracts",
      test_web: false,
      test_server: false,
    };
    expect([SERVER, WEB, CONTRACTS, RELAY].filter(runsInCiTestJobs(packages, outputs))).toEqual([
      CONTRACTS,
    ]);
    expect(runsInCiTestJobs(packages, { ...outputs, test: false })(CONTRACTS)).toBe(false);
  });

  it("keeps tests that no package owns", () => {
    const unowned = [
      ".github/scripts/workflow-credentials.test.cjs",
      "native/kde-snap-shot/src/activate.test.ts",
    ];
    expect(leftToCi(["package.json"], unowned)).toEqual([]);
  });

  it("keeps the tests of a package without a test script", () => {
    const untested = { name: "@t3tools/new", dir: "packages/new", hasTest: false };
    const { outputs } = decide(null, packages, true);
    expect(runsInCiTestJobs([untested], outputs)("packages/new/src/a.test.ts")).toBe(false);
  });
});
