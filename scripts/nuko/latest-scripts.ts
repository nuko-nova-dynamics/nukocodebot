// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone entry point runs before dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  args,
  assertRemote,
  checked,
  git,
  gitFetch,
  refreshMaintenance,
  refspec,
} from "./maintenance.ts";

const { repo, root, sandbox } = args();
const runs = NodePath.join(root, "catch-up", "scripts");
const longerThanAnyRun = 48 * 3_600_000;

assertRemote(repo, "origin", sandbox);
gitFetch(repo, "origin", refspec("main"));

NodeFS.mkdirSync(runs, { recursive: true, mode: 0o700 });
for (const earlier of NodeFS.readdirSync(runs)) {
  const folder = NodePath.join(runs, earlier);
  if (Date.now() - NodeFS.statSync(folder).mtimeMs > longerThanAnyRun)
    NodeFS.rmSync(folder, { recursive: true, force: true });
}

const thisRun = NodeFS.mkdtempSync(NodePath.join(runs, "run-"));
const build = NodePath.join(thisRun, "main");
const archive = `${build}.tar`;
NodeFS.mkdirSync(build);
git(
  repo,
  "archive",
  `--output=${archive}`,
  "refs/remotes/origin/main",
  "package.json",
  "scripts/nuko",
);
checked(build, "tar", ["-xf", archive]);
refreshMaintenance(thisRun, build, repo);
for (const unpacked of [build, archive]) NodeFS.rmSync(unpacked, { recursive: true });
console.log(NodePath.join(thisRun, "maintenance"));
