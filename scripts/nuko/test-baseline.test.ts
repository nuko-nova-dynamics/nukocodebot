// oxlint-disable effecttsgo/node-builtin-import -- Reads the temporary folder the compared tests use.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { expect, it } from "vite-plus/test";

import { normalizeFailure } from "./test-baseline.ts";

it("matches failures that differ only in a test's own temporary folder", () => {
  const failure = (root: string, folder: string) =>
    normalizeFailure(
      `ENAMETOOLONG: name too long, mkdir '${root}/t3-asset-deep-${folder}/d'\n    at make (/checkout/a.ts:1:1)`,
      "/checkout",
    );
  const upstream = failure(NodeOS.tmpdir(), "iqZtvM");
  expect(upstream).toBe("ENAMETOOLONG: name too long, mkdir '<temp>/d'");
  expect(failure(NodeFS.realpathSync(NodeOS.tmpdir()), "Ab12Cd")).toBe(upstream);
});
