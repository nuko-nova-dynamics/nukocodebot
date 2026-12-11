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
  assert.include(gitCheckCommand("../evil;rm", null), "/data/home/work/evilrm/*");
  assert.include(gitCheckCommand("row-1", null), "/data/home/work/row-1-try-*/*");
  assert.include(gitCheckCommand("row-1", null), "/data/home/work/row-1/.[!.]*");
});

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
