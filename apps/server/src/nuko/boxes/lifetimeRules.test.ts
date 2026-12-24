// oxlint-disable effecttsgo/node-builtin-import -- runs the generated git check on real repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";

import { boxThreadsCommand, parseBoxThreads, sharedBox } from "./boxThreads.ts";
import { formatGitState, gitCheckCommand, lostWork, parseGitCheck } from "./boxGit.ts";
import {
  boxCardAnswer,
  upperBoundCostUsd,
  CHILD_GRACE_MS,
  deleteReason,
  pullRequestUrl,
} from "./lifetimeRules.ts";
import {
  git,
  idle,
  inWorkFolder,
  runCheck,
  unsavedRepo,
  untrackedIn,
} from "./lifetimeRules.testkit.ts";

it("lists as open only unsettled top-level threads, from the box's own database", () => {
  inWorkFolder((home) => {
    NodeFS.mkdirSync(NodePath.join(home, ".nuko/userdata"), { recursive: true });
    const db = new NodeSqlite.DatabaseSync(NodePath.join(home, ".nuko/userdata/statev2.sqlite"));
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id, updated_at, archived_at,
        deleted_at, active_provider_thread_id, payload_json, created_at);
      CREATE TABLE orchestration_v2_projection_runs (thread_id, status, run_id, ordinal);
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id, payload_json);
    `);
    const add = db.prepare(
      "INSERT INTO orchestration_v2_projection_threads VALUES (?, 'then', ?, NULL, NULL, ?, 'then')",
    );
    const lineage = { relationshipToParent: null };
    const threads: Record<string, object> = {
      own: { lineage, settledOverride: "settled" },
      second: { lineage, settledOverride: null },
      forked: { lineage: { relationshipToParent: "fork" }, settledOverride: "active" },
      subagent: { lineage: { relationshipToParent: "subagent" } },
      side: { lineage: { relationshipToParent: "fork", sideChat: true } },
      step: { lineage: { ...lineage, workflowStep: true } },
      moved: { lineage, handoff: { state: "departed" } },
    };
    for (const [id, payload] of Object.entries(threads)) add.run(id, null, JSON.stringify(payload));
    add.run("archived", "then", JSON.stringify({ lineage }));
    db.exec(`INSERT INTO orchestration_v2_projection_runs VALUES
      ('own', 'completed', 'second-run', 2), ('own', 'failed', 'first-run', 1)`);
    db.close();
    const listed = parseBoxThreads(
      NodeChildProcess.spawnSync("bash", ["-c", boxThreadsCommand], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      }).stdout,
    )!;
    assert.lengthOf(listed, 8);
    assert.equal(listed.find((thread) => thread.threadId === "own")?.firstRunId, "first-run");
    const open = listed.filter((thread) => thread.open).map((thread) => thread.threadId);
    assert.sameMembers(open, ["second", "forked"]);
    assert.isTrue(sharedBox(listed, "own"));
    assert.isFalse(sharedBox([{ ...listed[0]!, threadId: "own", open: true }], "own"));
  });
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

it("counts a harness's own edit to .claude/settings.json as nothing to lose, and archives its diff", () =>
  inWorkFolder((work) => {
    const repo = NodePath.join(work, "req-1", "app");
    NodeFS.mkdirSync(NodePath.join(repo, ".claude"), { recursive: true });
    git("init", "-q", repo);
    const settings = NodePath.join(repo, ".claude", "settings.json");
    NodeFS.writeFileSync(settings, '{"plugins":["convex"]}\n');
    git("-C", repo, "add", ".");
    git("-C", repo, "commit", "-qm", "init");
    git("-C", repo, "remote", "add", "origin", repo);
    git("-C", repo, "fetch", "-q", "origin");
    NodeFS.writeFileSync(settings, '{"plugins":[]}\n');
    const churned = runCheck(work);
    assert.isNotNull(churned);
    assert.isNull(lostWork(churned!, true), JSON.stringify(churned));
    // A delete that keeps no archive (a nested box whose parent box is gone) still holds it.
    assert.equal(lostWork(churned!), "1 uncommitted or untracked file(s)");
    assert.include(formatGitState(churned!), '-{"plugins":["convex"]}');
    // Any other change there is work.
    NodeFS.writeFileSync(NodePath.join(repo, "notes.md"), "unsaved\n");
    assert.equal(lostWork(runCheck(work)!, true), "1 uncommitted or untracked file(s)");
  }));

it("an untracked .claude/settings.json is work, not a harness edit", () =>
  inWorkFolder((work) => {
    const repo = NodePath.join(work, "req-1", "app");
    NodeFS.mkdirSync(NodePath.join(repo, ".claude"), { recursive: true });
    git("init", "-q", repo);
    NodeFS.writeFileSync(NodePath.join(repo, ".claude", "settings.json"), "{}\n");
    assert.equal(lostWork(runCheck(work)!), "1 uncommitted or untracked file(s)");
  }));

it("reads a kept box's card: open waits, option 0 deletes, the chief's pick counts", () => {
  const card = {
    status: "answered" as const,
    answer: { option: 0 },
    picked: [0],
  };
  assert.equal(
    boxCardAnswer({ ...card, status: "open", answer: null, picked: undefined }),
    "pending",
  );
  assert.equal(boxCardAnswer(card), "delete");
  assert.equal(boxCardAnswer({ ...card, answer: { option: 1 }, picked: [1] }), "keep");
  assert.equal(
    boxCardAnswer({ ...card, answer: null, picked: undefined, closed: { by: "owner" } }),
    "closed",
  );
  assert.equal(boxCardAnswer(null), "closed");
  // Answered by the chief of staff for the owner: the shape is the same, and so is the outcome.
  assert.equal(
    boxCardAnswer({ ...card, answeredBy: { botThreadId: "chief", name: "Nico" } } as never),
    "delete",
  );
});
