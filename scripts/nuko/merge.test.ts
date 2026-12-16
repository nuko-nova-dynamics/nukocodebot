// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral git fixtures for the merge helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { dropDeletedUpstreamDocs, resolveMerge, unstaged } from "./merge.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  );

it("drops upstream edits and renames of docs Nuko deleted, and keeps docs Nuko tracks or upstream adds", () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-merge-"));
  const write = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), text);
  };
  git(cwd, "init", "-q", "-b", "main");
  write("docs/internals/03_providers.md", "providers\n");
  write("docs/internals/09_runtime.md", "runtime\n".repeat(20));
  write("docs/internals/bots.md", "bots\n");
  write("docs/internals/14_i18n.md", "i18n\n".repeat(20));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "checkout", "-qb", "upstream");
  write("docs/internals/03_providers.md", "providers, edited upstream\n");
  write("docs/internals/18_new.md", "new upstream doc\n");
  git(cwd, "mv", "docs/internals/09_runtime.md", "docs/internals/09_connection-runtime.md");
  NodeFS.appendFileSync(NodePath.join(cwd, "docs/internals/09_connection-runtime.md"), "edited\n");
  git(cwd, "mv", "docs/internals/14_i18n.md", "docs/internals/14_translations.md");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "upstream edit");
  git(cwd, "checkout", "-q", "main");
  git(cwd, "rm", "-q", "docs/internals/03_providers.md", "docs/internals/09_runtime.md");
  git(cwd, "mv", "docs/internals/14_i18n.md", "docs/internals/14_translations.md");
  git(cwd, "commit", "-qm", "nuko deletes the doc");
  NodeChildProcess.spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "merge",
      "--no-ff",
      "--no-commit",
      "upstream",
    ],
    { cwd },
  );

  expect(dropDeletedUpstreamDocs(cwd, "upstream").sort()).toEqual([
    "docs/internals/03_providers.md",
    "docs/internals/09_connection-runtime.md",
    "docs/internals/09_runtime.md",
    "docs/internals/14_i18n.md",
  ]);
  expect(git(cwd, "diff", "--name-only", "--diff-filter=U")).toBe("");
  expect(NodeFS.existsSync(NodePath.join(cwd, "docs/internals/03_providers.md"))).toBe(false);
  expect(NodeFS.readFileSync(NodePath.join(cwd, "docs/internals/bots.md"), "utf8")).toBe("bots\n");
  expect(NodeFS.existsSync(NodePath.join(cwd, "docs/internals/18_new.md"))).toBe(true);
  expect(NodeFS.existsSync(NodePath.join(cwd, "docs/internals/14_translations.md"))).toBe(true);
  NodeFS.rmSync(cwd, { recursive: true, force: true });
});

it("takes upstream's deletion of a catalog Nuko changed, and leaves one Nuko deleted for the resolver", async () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-merge-"));
  const dir = "apps/web/src/i18n/translations";
  const write = (file: string, entries: Record<string, string>) => {
    NodeFS.mkdirSync(NodePath.join(cwd, dir), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, dir, file), JSON.stringify(entries));
  };
  git(cwd, "init", "-q", "-b", "main");
  write("de.json", { a: "T3 Code" });
  write("fr.json", { a: "T3 Code" });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "checkout", "-qb", "upstream");
  git(cwd, "rm", "-q", `${dir}/de.json`);
  write("fr.json", { a: "T3 Code", b: "new" });
  git(cwd, "commit", "-qam", "upstream drops de, edits fr");
  git(cwd, "checkout", "-q", "main");
  write("de.json", { a: "Nuko" });
  git(cwd, "rm", "-q", `${dir}/fr.json`);
  git(cwd, "commit", "-qam", "nuko rebrands de, drops fr");
  NodeChildProcess.spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "merge",
      "--no-ff",
      "--no-commit",
      "upstream",
    ],
    { cwd },
  );
  expect(unstaged(cwd).sort()).toEqual([`${dir}/de.json`, `${dir}/fr.json`]);

  await resolveMerge(cwd, "upstream", () => {}, null);

  expect(unstaged(cwd)).toEqual([`${dir}/fr.json`]);
  expect(NodeFS.existsSync(NodePath.join(cwd, dir, "de.json"))).toBe(false);
  expect(git(cwd, "ls-files", "--", `${dir}/de.json`)).toBe("");
  NodeFS.rmSync(cwd, { recursive: true, force: true });
});
