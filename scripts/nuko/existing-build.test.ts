// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral Nuko homes for build pointers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { existingBuild } from "./maintenance.ts";

it.skipIf(process.platform === "win32")(
  "a pointer whose build was deleted is no build when asked, and an error otherwise",
  () => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-home-")),
    );
    NodeFS.mkdirSync(NodePath.join(root, "builds", "kept"), { recursive: true });
    NodeFS.symlinkSync(NodePath.join(root, "builds", "kept"), NodePath.join(root, "current"));
    NodeFS.symlinkSync(NodePath.join(root, "builds", "deleted"), NodePath.join(root, "previous"));

    expect(existingBuild(root, "current")).toBe(
      NodeFS.realpathSync(NodePath.join(root, "builds", "kept")),
    );
    expect(existingBuild(root, "previous", false, true)).toBeUndefined();
    expect(() => existingBuild(root, "previous", false)).toThrow(/ENOENT/);
    expect(existingBuild(root, "missing", false, true)).toBeUndefined();
  },
);
