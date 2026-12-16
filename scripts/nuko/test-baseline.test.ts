// oxlint-disable effecttsgo/node-builtin-import -- Reads the temporary folder the compared tests use.
import * as NodeCrypto from "node:crypto";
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

const file = "apps/server/src/nuko/constitution/dec6AuthorityReplay.test.ts";
const entry = (name: string, messages: string[]) => JSON.stringify([name, messages]);

it("names the new failing tests and file and leaves out their error text", () => {
  const messages = [
    'AssertionError: {"provider":{"auth":{"apiKey":"nested-json-fixture-a1b2c3"}}}',
    'AssertionError: "Authorization: Bearer quoted-bearer-fixture-d4e5f6"',
    "AssertionError: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nprivate-key-body-fixture-g7h8\n-----END PRIVATE KEY-----",
    "AssertionError: token: wrapped-secret-fixture-\n  i9j0k1-continued",
    'AssertionError: DEPLOY_PASSPHRASE="correct horse battery fixture"',
  ];
  const message = newFailureMessage(
    file,
    [entry("replay > rejects a forged grant", messages), entry("replay > signs", messages)],
    [entry("replay > signs", ["AssertionError: an older error"])],
  );
  expect(message).toBe(
    `New test failure in ${file}: replay > rejects a forged grant; replay > signs (upstream fails it with a different error).`,
  );
  for (const secret of [
    "nested-json-fixture-a1b2c3",
    "quoted-bearer-fixture-d4e5f6",
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
    "private-key-body-fixture-g7h8",
    "wrapped-secret-fixture",
    "i9j0k1-continued",
    "correct horse battery fixture",
    "AssertionError",
  ])
    expect(message).not.toContain(secret);
});

it("names every new failing test when 101 differ only by commit SHA", () => {
  const shas = Array.from({ length: 101 }, (_, index) =>
    NodeCrypto.createHash("sha1").update(String(index)).digest("hex"),
  );
  const message = newFailureMessage(
    file,
    shas.map((sha) => entry(`replay > replays commit ${sha}`, [`AssertionError: ${sha}`])),
    [],
  );
  expect(message).toBe(
    `New test failure in ${file}: ${shas.map((sha) => `replay > replays commit ${sha}`).join("; ")}.`,
  );
});
