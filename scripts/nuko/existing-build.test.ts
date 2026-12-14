// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral Nuko homes for build pointers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { existingBuild } from "./maintenance.ts";

it("a pointer whose build was deleted is no build when asked, and an error otherwise", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-home-")),
  );
  const point = (name: string, build: string) =>
    NodeFS.writeFileSync(
      NodePath.join(root, name),
      JSON.stringify(NodePath.join(root, "builds", build)),
    );
  NodeFS.mkdirSync(NodePath.join(root, "builds", "kept"), { recursive: true });
  point("current", "kept");
  point("previous", "deleted");

  expect(existingBuild(root, "current", true)).toBe(NodePath.join(root, "builds", "kept"));
  expect(existingBuild(root, "previous", true, true)).toBeUndefined();
  expect(() => existingBuild(root, "previous", true)).toThrow(/ENOENT/);
  expect(existingBuild(root, "missing", true, true)).toBeUndefined();
});
