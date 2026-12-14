// oxlint-disable effecttsgo/node-builtin-import -- Use real Git and files in a disposable fixture.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { captureChanges, git, installChanges, safeFile } from "./git.ts";

it("accepts a normal relative file and rejects escaping or Git metadata paths", () => {
  const root = NodePath.resolve("fixture");
  expect(safeFile(root, "folder/ok.txt")).toBe(NodePath.join(root, "folder", "ok.txt"));
  for (const path of ["/escape", "../escape", "foo/.Git/config", "file:stream", "a\\b"])
    expect(() => safeFile(root, path)).toThrow(/cannot safely copy/u);
});

it("round-trips staged and unstaged tracked changes, ignores untracked secrets and keeps modes", async () => {
  const fixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-move-git-"));
  try {
    const root = await NodeFSP.realpath(fixture);
    const copy = NodePath.join(root, "worker");
    await git(root, ["init", "-q"]);
    await NodeFSP.writeFile(NodePath.join(root, "tracked"), "base\n");
    await git(root, ["add", "tracked"]);
    await NodeFSP.writeFile(NodePath.join(root, ".gitignore"), ".env\ntracked\n");
    await git(root, ["add", ".gitignore"]);
    await git(root, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "base",
    ]);
    await git(root, ["worktree", "add", "--detach", copy, "HEAD"]);
    await NodeFSP.writeFile(NodePath.join(root, "tracked"), "index\n");
    await git(root, ["add", "tracked"]);
    await NodeFSP.writeFile(NodePath.join(root, "tracked"), "working\n");
    await NodeFSP.writeFile(NodePath.join(root, ".env"), "excluded");
    await NodeFSP.writeFile(NodePath.join(root, "new"), "copied");
    await NodeFSP.chmod(NodePath.join(root, "new"), 0o754);

    // Put the linked checkout outside Git's untracked search.
    await NodeFSP.appendFile(NodePath.join(root, ".git/info/exclude"), "\n/worker/\n");
    const changes = await captureChanges(root);
    expect(changes.untracked.map(({ path }) => path)).toEqual(["new"]);
    await installChanges(copy, changes);
    expect((await git(copy, ["show", ":tracked"])).toString()).toBe("index\n");
    expect(await NodeFSP.readFile(NodePath.join(copy, "tracked"), "utf8")).toBe("working\n");
    expect((await NodeFSP.stat(NodePath.join(copy, "new"))).mode & 0o777).toBe(0o754);
    await expect(NodeFSP.stat(NodePath.join(copy, ".env"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await NodeFSP.rm(fixture, { recursive: true, force: true });
  }
});
