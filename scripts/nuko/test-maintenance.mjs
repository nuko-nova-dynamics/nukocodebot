// @effect-diagnostics nodeBuiltinImport:off - Exercise the standalone installer with disposable files.
import * as NodeAssert from "node:assert";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { verifyUpdate } from "./acceptance.ts";
import { existingBuild, git, pointLink, refreshMaintenance } from "./maintenance.ts";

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

NodeTest.test("only accepted upstream main history can be installed", () => {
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
    const main = commit("Accepted main");
    const next = commit("Unaccepted upstream");
    const tips = { main: next };
    verifyUpdate(repo, main, tips, { main });
    NodeAssert.strict.throws(() => verifyUpdate(repo, next, tips, { main }), /unaccepted/);
    verifyUpdate(repo, next, tips, tips);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("a missing candidate script leaves the installed updater intact", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-refresh-"));
  try {
    const installed = NodePath.join(root, "maintenance");
    const build = NodePath.join(root, "build");
    const source = NodePath.join(build, "scripts", "nuko");
    NodeFS.mkdirSync(installed);
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(installed, "serve.sh"), "installed");
    NodeFS.writeFileSync(NodePath.join(source, "serve.sh"), "candidate");
    NodeAssert.strict.throws(() => refreshMaintenance(root, build, build), /Could not refresh/);
    NodeAssert.strict.equal(
      NodeFS.readFileSync(NodePath.join(installed, "serve.sh"), "utf8"),
      "installed",
    );
    NodeAssert.strict.deepEqual(NodeFS.readdirSync(installed), ["serve.sh"]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
