// @effect-diagnostics nodeBuiltinImport:off - Exercise the standalone installer with disposable files.
import * as NodeAssert from "node:assert";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { verifyUpdate } from "./acceptance.ts";
import {
  existingBuild,
  git,
  gitFetch,
  job,
  json,
  lineStamper,
  pointLink,
  refreshMaintenance,
} from "./maintenance.ts";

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

NodeTest.test("each server log line starts with its prefix, even when split across writes", () => {
  const stamper = lineStamper(() => "2026-12-01T02:48:50.000Z 60783520ad");
  NodeAssert.strict.equal(
    stamper.write("first\r\nsec"),
    "2026-12-01T02:48:50.000Z 60783520ad first\n",
  );
  NodeAssert.strict.equal(
    stamper.write("ond\nthi"),
    "2026-12-01T02:48:50.000Z 60783520ad second\n",
  );
  NodeAssert.strict.equal(stamper.flush(), "2026-12-01T02:48:50.000Z 60783520ad thi\n");
  NodeAssert.strict.equal(stamper.flush(), "");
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

NodeTest.test(
  "a button request gets a skipped result without raising a failure alert",
  async () => {
    const { job, Skip } = await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-request-"));
    const id = "nuko-00000000-0000-4000-8000-000000000001";
    try {
      await job(
        root,
        "update",
        async ({ step }) => {
          step("Fetch Nuko main");
          throw new Skip("Nuko main changed. Check for updates again.");
        },
        { request: id },
      );
      const result = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, "update", `${id}.json`), "utf8"),
      );
      NodeAssert.strict.equal(result.status, "skipped");
      NodeAssert.strict.equal(result.step, "Fetch Nuko main");
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "maintenance-failures")),
        false,
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "the installed Unix wrapper records a failed request when Node cannot start",
  {
    skip: NodePath.sep === "\\",
  },
  async () => {
    const { spawnSync } = await import("node:child_process");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-wrapper-"));
    const id = "nuko-00000000-0000-4000-8000-000000000002";
    try {
      const maintenance = NodePath.join(root, "maintenance");
      const update = NodePath.join(root, "update");
      NodeFS.mkdirSync(maintenance);
      NodeFS.mkdirSync(update);
      NodeFS.copyFileSync(
        NodePath.join(import.meta.dirname, "update.sh"),
        NodePath.join(maintenance, "update.sh"),
      );
      NodeFS.writeFileSync(
        NodePath.join(maintenance, "runtime.sh"),
        "nuko_load_service_env() { return 0; }\nnuko_maintenance_node() { return 64; }\n",
      );
      NodeFS.writeFileSync(NodePath.join(update, "request"), `${id}\n${"a".repeat(40)}\n`);
      const launched = spawnSync("bash", [NodePath.join(maintenance, "update.sh")]);
      NodeAssert.strict.equal(launched.status, 64);
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(update, "request")), false);
      const result = JSON.parse(NodeFS.readFileSync(NodePath.join(update, `${id}.json`), "utf8"));
      NodeAssert.strict.equal(result.status, "failed");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("service update rejects an invalid request and skips a moved target", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-target-")),
  );
  try {
    const repo = NodePath.join(root, "repo");
    const origin = NodePath.join(root, "origin.git");
    NodeFS.mkdirSync(repo);
    NodeFS.mkdirSync(origin);
    git(origin, "init", "--bare");
    git(repo, "init", "-b", "main");
    git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "Nuko main",
    );
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "origin", "main");
    const args = [
      NodePath.join(import.meta.dirname, "service.ts"),
      "update",
      "--sandbox",
      root,
      "--repo",
      repo,
    ];
    const node = process.execPath;
    const invalid = spawnSync(node, [
      ...args,
      "--request",
      "../invalid",
      "--target",
      "a".repeat(40),
    ]);
    NodeAssert.strict.notEqual(invalid.status, 0);
    const id = "nuko-00000000-0000-4000-8000-000000000003";
    const moved = spawnSync(node, [...args, "--request", id, "--target", "a".repeat(40)]);
    NodeAssert.strict.equal(moved.status, 0, moved.stderr.toString());
    const result = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, "update", `${id}.json`), "utf8"),
    );
    NodeAssert.strict.equal(result.status, "skipped");
    NodeAssert.strict.match(result.reason, /main changed/);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "maintenance refresh installs both button request launchers and their coordinator",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-refresh-button-"));
    try {
      const checkout = NodePath.resolve(import.meta.dirname, "../..");
      refreshMaintenance(root, checkout, checkout);
      const installed = NodePath.join(root, "maintenance");
      for (const file of [
        "update.sh",
        "windows-launch.ps1",
        "service.ts",
        "maintenance.ts",
        "acceptance.ts",
      ]) {
        NodeAssert.strict.equal(
          NodeFS.readFileSync(NodePath.join(installed, file), "utf8"),
          NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"),
        );
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a failed git command leaves git's message in the log and the reason", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-git-failure-"));
  const exitCode = process.exitCode;
  try {
    const repo = NodePath.join(root, "repo");
    NodeFS.mkdirSync(repo);
    git(repo, "init");
    const remote =
      "https://x-access-token:ghp_secret1234567890@127.0.0.1:1/nuko.git?access_token=querysecret987";
    await job(root, "update", async ({ step }) => {
      step("Fetch Nuko main");
      gitFetch(repo, "--no-tags", remote, "main");
    });
    const last = json(NodePath.join(root, "update", "last.json"));
    const log = NodeFS.readFileSync(last.logPath, "utf8");
    NodeAssert.strict.equal(last.status, "failed");
    NodeAssert.strict.match(last.reason, /^git failed \(128\): fatal: unable to access/);
    NodeAssert.strict.match(
      log,
      /\$ git fetch --no-tags https:\/\/\*\*\*@127\.0\.0\.1:1\/nuko\.git\?access_token=\*\*\* main/,
    );
    NodeAssert.strict.match(log, /stderr:\nfatal: unable to access/);
    NodeAssert.strict.doesNotMatch(JSON.stringify(last) + log, /ghp_|secret/);
  } finally {
    process.exitCode = exitCode;
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("the update job deletes its logs older than a week", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-prune-"));
  try {
    const folder = NodePath.join(root, "update");
    NodeFS.mkdirSync(folder);
    const old = NodePath.join(folder, "old.log");
    const recent = NodePath.join(folder, "recent.log");
    NodeFS.writeFileSync(old, "");
    NodeFS.writeFileSync(recent, "");
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
    NodeFS.utimesSync(old, eightDaysAgo, eightDaysAgo);
    await job(root, "update", async () => {});
    NodeAssert.strict.equal(NodeFS.existsSync(old), false);
    NodeAssert.strict.equal(NodeFS.existsSync(recent), true);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
