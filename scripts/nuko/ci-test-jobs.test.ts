// oxlint-disable effecttsgo/node-builtin-import -- finds the repository root for the real test commands
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { decide, readWorkspace } from "../../.github/scripts/ci-changes.cjs";
import { leftToCi, runsEveryTest, runsInCiTestJobs, testCommand } from "./ci-test-jobs.ts";

const root = NodeURL.fileURLToPath(new URL("../..", import.meta.url));
const commandOf = (dir: string) => testCommand(root, dir);
const packages = readWorkspace();
const delegated = (changed: ReadonlyArray<string>, tests: ReadonlyArray<string>) =>
  tests.filter(
    runsInCiTestJobs(packages, decide([...changed], packages, false).outputs, commandOf),
  );

const SERVER = "apps/server/src/server.test.ts";
const WEB = "apps/web/src/router.test.ts";
const CONTRACTS = "packages/contracts/src/settings.test.ts";
const RELAY = "infra/relay/src/worker.test.ts";

describe("tests left to ci.yml", () => {
  it("leaves out only the packages whose job runs for the change", () => {
    expect(delegated(["apps/web/src/router.ts"], [SERVER, WEB, CONTRACTS, RELAY])).toEqual([WEB]);
    expect(delegated(["package.json"], [SERVER, WEB, CONTRACTS, RELAY])).toEqual([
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
    expect(
      [SERVER, WEB, CONTRACTS, RELAY].filter(runsInCiTestJobs(packages, outputs, commandOf)),
    ).toEqual([CONTRACTS]);
    expect(runsInCiTestJobs(packages, { ...outputs, test: false }, commandOf)(CONTRACTS)).toBe(
      false,
    );
  });

  it("keeps tests that no package owns", () => {
    const unowned = [
      ".github/scripts/workflow-credentials.test.cjs",
      "native/kde-snap-shot/src/activate.test.ts",
    ];
    expect(delegated(["package.json"], unowned)).toEqual([]);
  });

  it("knows the test command of every package but marketing, whose config runs fewer files", () => {
    const unknown = packages.filter(
      ({ name, dir, hasTest }) =>
        (hasTest || name === "@t3tools/web") && !runsEveryTest(dir, commandOf(dir)),
    );
    expect(unknown.map(({ dir }) => dir)).toEqual(["apps/marketing"]);
    expect(delegated(["package.json"], ["apps/marketing/src/a.story.ts"])).toEqual([]);
  });

  it("keeps the tests of a package whose test command runs only some files", () => {
    const { outputs } = decide(null, packages, true);
    for (const narrowed of ["vp test run src/one.test.ts", undefined]) {
      expect(runsInCiTestJobs(packages, outputs, () => narrowed)(CONTRACTS)).toBe(false);
    }
  });

  it("keeps a test file that is gone, so its step fails here", () => {
    const { outputs } = decide(null, packages, true);
    const inCi = leftToCi(root, packages, outputs);
    expect(inCi("apps/web/src/reactCompilerCoverage.test.ts")).toBe(true);
    expect(inCi("apps/web/src/deletedCoverage.test.ts")).toBe(false);
  });

  it("keeps the tests of a package without a test script", () => {
    const untested = { name: "@t3tools/new", dir: "packages/new", hasTest: false, deps: [] };
    const command = () => "vp test run --config ../../vite.config.ts --dir .";
    const { outputs } = decide(null, [...packages, untested], true);
    const listed = { ...outputs, test_packages: untested.name };
    const file = "packages/new/src/a.test.ts";
    expect(runsInCiTestJobs([untested], outputs, command)(file)).toBe(false);
    expect(runsInCiTestJobs([untested], listed, command)(file)).toBe(false);
    expect(runsInCiTestJobs([{ ...untested, hasTest: true }], listed, command)(file)).toBe(true);
  });
});
