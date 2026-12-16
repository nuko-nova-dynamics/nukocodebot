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
});

it("masks credentials in the names of new failing tests", () => {
  const entry = (name: string) => JSON.stringify([name, ["AssertionError"]]);
  const hex = "deadbeef".repeat(8);
  const message = newFailureMessage("src/nuko/a.test.ts", [
    entry("suite > rejects OPENAI_API_KEY=sk-live-fixture1234567890"),
    entry('suite > parses {"apiKey":"json-secret-123456"}'),
    entry("suite > follows https://auth.example.test/oauth?code=oauth-code-123456"),
    entry("suite > rejects ghp_fixture1234567890"),
    entry(`suite > rejects ${hex}`),
    entry("suite > keeps normal test names"),
  ]);
  for (const secret of [
    "sk-live-fixture1234567890",
    "json-secret-123456",
    "oauth-code-123456",
    "ghp_fixture1234567890",
    hex,
  ])
    expect(message).not.toContain(secret);
  expect(message).toContain("OPENAI_API_KEY=***");
  expect(message).toContain('{"apiKey":"***"}');
  expect(message).toContain("code=***");
  expect(message).toContain("src/nuko/a.test.ts");
  expect(message).toContain("suite > keeps normal test names");
});
