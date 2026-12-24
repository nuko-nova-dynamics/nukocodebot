// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone entry point runs before dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { checked, git, gitFetch, json, refreshMaintenance, refspec } from "./maintenance.ts";

const installed = import.meta.dirname;
const { repo } = json<{ repo: string }>(NodePath.join(installed, "config.json"));
const copies = NodePath.join(installed, "..", "catch-up", "scripts");
const twoDaysAgo = Date.now() - 48 * 3_600_000;

gitFetch(repo, "origin", refspec("main"));
const commit = git(repo, "rev-parse", "refs/remotes/origin/main");
const copy = NodePath.join(copies, commit);

NodeFS.mkdirSync(copies, { recursive: true, mode: 0o700 });
if (!NodeFS.existsSync(copy)) {
  const stage = NodeFS.mkdtempSync(NodePath.join(copies, ".stage-"));
  try {
    const build = NodePath.join(stage, "build");
    const archive = NodePath.join(stage, "main.tar");
    NodeFS.mkdirSync(build);
    git(repo, "archive", `--output=${archive}`, commit, "package.json", "scripts/nuko");
    checked(build, "tar", ["-xf", archive]);
    refreshMaintenance(stage, build, repo);
    NodeFS.renameSync(NodePath.join(stage, "maintenance"), copy);
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}
for (const other of NodeFS.readdirSync(copies)) {
  const folder = NodePath.join(copies, other);
  if (other !== commit && NodeFS.statSync(folder).mtimeMs < twoDaysAgo)
    NodeFS.rmSync(folder, { recursive: true, force: true });
}
console.log(copy);
