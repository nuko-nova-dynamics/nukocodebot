// oxlint-disable effecttsgo/node-builtin-import -- Reads the temporary folder the compared tests use.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { expect, it } from "vite-plus/test";

import { newFailureMessage, normalizeFailure } from "./test-baseline.ts";

const failure = (root: string, folder: string) =>
  normalizeFailure(
    `ENOENT: open '${root}/${folder}/data.csv'\n    at open (/checkout/a.ts:1:1)`,
    "/checkout",
  );

it("matches failures that differ only in a temporary folder's random suffix", () => {
  const upstream = failure(NodeOS.tmpdir(), "t3-download-root-iqZtvM");
  expect(upstream).toBe("ENOENT: open '<temp>/t3-download-root-XXXXXX/data.csv'");
  expect(failure(NodeFS.realpathSync(NodeOS.tmpdir()), "t3-download-root-Ab12Cd")).toBe(upstream);
});

it("keeps failures in different temporary folders apart", () => {
  expect(failure(NodeOS.tmpdir(), "t3-download-outside-iqZtvM")).not.toBe(
    failure(NodeOS.tmpdir(), "t3-download-root-iqZtvM"),
  );
});

it("keeps short folder names directly under the temporary folder apart", () => {
  expect(failure(NodeOS.tmpdir(), "export")).not.toBe(failure(NodeOS.tmpdir(), "import"));
});

it("names the new failing tests, not only their file", () => {
  const entry = (name: string) => JSON.stringify([name, [`AssertionError: ${name}`]]);
  expect(newFailureMessage("a.test.ts", [entry("suite > adds"), entry("suite > removes")])).toBe(
    "New test failure in a.test.ts: suite > adds; suite > removes.",
  );
  expect(
    newFailureMessage(
      "a.test.ts",
      Array.from({ length: 7 }, (_, index) => entry(`case ${index}`)),
    ),
  ).toBe("New test failure in a.test.ts: case 0; case 1; case 2; case 3; case 4; and 2 more.");
});
