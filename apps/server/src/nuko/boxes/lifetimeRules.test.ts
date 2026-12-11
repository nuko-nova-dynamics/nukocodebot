// oxlint-disable effecttsgo/node-builtin-import -- runs the generated git check on real repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { formatGitState, gitCheckCommand, lostWork, parseGitCheck } from "./boxGit.ts";
import {
  upperBoundCostUsd,
  CHILD_GRACE_MS,
  deleteReason,
  pullRequestUrl,
} from "./lifetimeRules.ts";

const idle = { watching: 0, turn_ended_at: "2026-12-09T18:00:00.000Z", settled_at: null };
const now = Date.parse("2026-12-09T18:30:00.000Z");
const top = { parent_thread_id: null };

it("keeps a top-level box until it settles or every pull request merged", () => {
  const rule = (
    life: { watching: number; turn_ended_at: string | null; settled_at: string | null },
    states: Array<string | null>,
  ) =>
    deleteReason({
      row: top,
      life,
      pullRequests: states.map((state) => ({ state })),
      parentSettled: false,
      nowMs: now,
    });
  assert.equal(rule(idle, []), null, "finished with nothing linked: kept until settled");
  assert.equal(rule(idle, ["open"]), null, "an open pull request keeps it");
  assert.equal(rule(idle, ["merged", "closed"]), null, "a closed one is not merged");
  assert.equal(rule(idle, ["merged", "merged"]), "merged");
  assert.equal(rule({ ...idle, settled_at: "2026-12-09T18:01:00.000Z" }, ["open"]), "settled");
  assert.equal(
    rule({ watching: 1, turn_ended_at: null, settled_at: null }, ["merged"]),
    null,
    "a running turn keeps it",
  );
});

it("ties a child box to its parent and gives it two hours after its run", () => {
  const child = { parent_thread_id: "parent" };
  const rule = (nowMs: number, states: Array<string | null>, parentSettled = false) =>
    deleteReason({
      row: child,
      life: { ...idle, settled_at: "x" },
      pullRequests: states.map((state) => ({ state })),
      parentSettled,
      nowMs,
    });
  const ended = Date.parse(idle.turn_ended_at);
  assert.equal(rule(ended + CHILD_GRACE_MS - 1, []), null, "its own settle is no signal");
  assert.equal(rule(ended + CHILD_GRACE_MS, []), "child-finished");
  assert.equal(rule(ended + CHILD_GRACE_MS, ["open"]), null);
  assert.equal(rule(ended, ["open"], true), "parent-settled");
});

it("parses the box's git check and says what a delete would lose", () => {
  const state = parseGitCheck(
    "@@REPO /w/r\nS /w/r:  M a.ts\nS /w/r: ?? b.ts\nC abc123 wip\nT stash@{0}: x\n@@DONE\n",
  );
  assert.isNotNull(state);
  assert.equal(
    lostWork(state!),
    "2 uncommitted or untracked file(s), 1 commit(s) on no remote, 1 stash entr(ies)",
  );
  assert.include(formatGitState(state!), "abc123 wip");
  assert.isNull(lostWork(parseGitCheck("@@REPO /w/r\n@@DONE")!));
  const scratch = parseGitCheck("F /s/answer.md\nC abc123 wip\nC abc123 wip\n@@DONE")!;
  assert.deepEqual(scratch.files, ["/s/answer.md"]);
  assert.equal(lostWork(scratch), "1 commit(s) on no remote", "a commit seen twice counts once");
  assert.isNull(parseGitCheck("@@REPO /w/r\n"), "an unfinished check proves nothing");
  assert.include(gitCheckCommand("row-1", "/x/it's"), `'/x/it'\\''s'`);
  assert.include(gitCheckCommand("../evil;rm", null), "'/data/home/work/evilrm'/*");
});

/** Runs `body` with a fresh work folder, removed after. */
const inWorkFolder = (body: (work: string) => void) => {
  const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-box-work-"));
  try {
    body(work);
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
};

const git = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    stdio: "pipe",
  });

/** A repository at `repo` with an untracked `notes.md`. */
const unsavedRepo = (repo: string) => {
  NodeFS.mkdirSync(repo, { recursive: true });
  git("init", "-q", repo);
  NodeFS.writeFileSync(NodePath.join(repo, "notes.md"), "unsaved\n");
};

/** The generated check, run by bash over `work`, as parsed; its exit code is not used. */
const runCheck = (work: string, env: NodeJS.ProcessEnv = process.env) =>
  parseGitCheck(
    NodeChildProcess.spawnSync("bash", ["-c", gitCheckCommand("req-1", null, work)], {
      encoding: "utf8",
      env,
    }).stdout,
  );

const untrackedIn = (state: ReturnType<typeof parseGitCheck>, repo: string) =>
  state?.changes.some((line) => line.startsWith(`${repo}: ?? notes.md`)) === true;

it("the git check finds unsaved work in retry and dot-named clone folders", () =>
  inWorkFolder((work) => {
    const repos = ["req-1/.github", "req-1/..app", "req-1-try-2/app"].map((folder) =>
      NodePath.join(work, folder),
    );
    for (const repo of repos) unsavedRepo(repo);
    const state = runCheck(work);
    assert.isNotNull(state);
    assert.sameMembers([...state!.repositories], repos);
    for (const repo of repos) assert.isTrue(untrackedIn(state, repo), repo);
    assert.include(lostWork(state!) ?? "", "3 uncommitted or untracked file(s)");
  }));

it("the git check finds a clone made in the request's folder itself", () =>
  inWorkFolder((work) => {
    // An older box cloned a repository whose name was `.` there: only root-level files.
    const repo = NodePath.join(work, "req-1");
    unsavedRepo(repo);
    const state = runCheck(work);
    assert.isTrue(untrackedIn(state, repo), JSON.stringify(state));
  }));

it("the git check lists untracked files whatever the config, and fails when git does", () =>
  inWorkFolder((work) => {
    const repo = NodePath.join(work, "req-1", "app");
    unsavedRepo(repo);
    git("-C", repo, "config", "status.showUntrackedFiles", "no");
    assert.isTrue(untrackedIn(runCheck(work), repo), "untracked files hidden by config");

    // A git whose worktree list fails: the check must not claim it finished.
    const bin = NodePath.join(work, "bin");
    NodeFS.mkdirSync(bin);
    const real = NodeChildProcess.execFileSync("bash", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    NodeFS.writeFileSync(
      NodePath.join(bin, "git"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = worktree ] && exit 128; done\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    assert.isNull(runCheck(work, { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }));
  }));

it("the git check fails on a checkout git cannot read, instead of taking it for scratch", () =>
  inWorkFolder((work) => {
    const repo = NodePath.join(work, "req-1", "app");
    unsavedRepo(repo);
    NodeFS.writeFileSync(NodePath.join(repo, ".git", "config"), "[core\nbroken = =\n");
    assert.isNull(runCheck(work));
  }));

it("the git check counts no commit in a clean clone of an empty repository", () =>
  inWorkFolder((work) => {
    const remote = NodePath.join(work, "remote.git");
    git("init", "-q", "--bare", remote);
    git("clone", "-q", remote, NodePath.join(work, "req-1", "app"));
    const state = runCheck(work);
    assert.isNotNull(state);
    assert.deepEqual([...state!.unpushed], []);
    assert.isNull(lostWork(state!));
  }));

it("normalizes pull request URLs and prices a box from creation", () => {
  assert.equal(
    pullRequestUrl("https://github.com/a/b/pull/529/files"),
    "https://github.com/a/b/pull/529",
  );
  assert.isNull(pullRequestUrl("https://github.com/a/b/issues/3"));
  assert.equal(
    upperBoundCostUsd(
      { size: 4, created_at: "2026-12-09T18:00:00.000Z" },
      Date.parse("2026-12-09T19:00:00.000Z"),
    ),
    0.0384,
  );
});
