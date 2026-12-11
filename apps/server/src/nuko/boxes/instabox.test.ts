// oxlint-disable effecttsgo/node-builtin-import -- An empty temporary home folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import { failureOf, INSTABOX_NOT_SET_UP, resolveCli } from "./instabox.ts";

it("says instabox is not set up when this machine has no CLI", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-instabox-"));
  try {
    const result = resolveCli(home, false, { env: {}, home, systemDirs: [] });
    expect("error" in result && result.error.message).toBe(
      `${INSTABOX_NOT_SET_UP}: install its CLI (pnpm add -g instabox), then sign in.`,
    );
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

it("says instabox is not set up when its CLI is not signed in", () => {
  const stdout = JSON.stringify({
    error: { code: "not_logged_in", message: "not logged in; run `instabox login`" },
  });
  expect(failureOf(stdout, "")).toEqual({
    code: "not_logged_in",
    message: `${INSTABOX_NOT_SET_UP}: its CLI is not signed in (instabox login).`,
  });
});
