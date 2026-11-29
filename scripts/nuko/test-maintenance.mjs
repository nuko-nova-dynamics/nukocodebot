// @effect-diagnostics nodeBuiltinImport:off - Exercise the standalone installer with disposable files.
import * as NodeAssert from "node:assert";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { verifyUpdate } from "./acceptance.ts";
import { existingBuild, git, pointLink } from "./maintenance.ts";

NodeTest.test("build pointers can be switched and restored", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pointer-")),
  );
  try {
    const active = NodePath.join(root, "builds", "active");
    const next = NodePath.join(root, "builds", "next");
    const current = NodePath.join(root, "current");
    NodeFS.mkdirSync(active, { recursive: true });
    NodeFS.mkdirSync(next);
    NodeAssert.strict.equal(existingBuild(root, "current", true), undefined);
    for (const build of [active, next, active]) {
      pointLink(current, build, true);
      NodeAssert.strict.equal(existingBuild(root, "current", true), build);
    }
    pointLink(current, root, true);
    NodeAssert.strict.throws(() => existingBuild(root, "current", true), /under the Nuko home/);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("an upstream commit stays accepted when it reaches the other upstream branch", () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-acceptance-"));
  try {
    git(repo, "init");
    git(repo, "config", "user.name", "Nuko Test");
    git(repo, "config", "user.email", "nuko@example.test");
    git(repo, "config", "commit.gpgSign", "false");
    const commit = (message) => {
      git(repo, "commit", "--allow-empty", "-m", message);
      return git(repo, "rev-parse", "HEAD");
    };
    const bots = commit("Accepted Bots");
    const main = commit("Accepted main");
    const next = commit("Unaccepted upstream");
    const tips = { bots: next, main };
    verifyUpdate(repo, main, tips, { bots, main });
    NodeAssert.strict.throws(() => verifyUpdate(repo, next, tips, { bots, main }), /unaccepted/);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});
