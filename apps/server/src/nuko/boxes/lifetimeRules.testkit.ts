// oxlint-disable effecttsgo/node-builtin-import -- runs the generated git check on real repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { gitCheckCommand, parseGitCheck } from "./boxGit.ts";

/** A box whose turn ended half an hour ago, read now. */
export const idle = { watching: 0, turn_ended_at: "2026-12-09T18:00:00.000Z", settled_at: null };
export const now = Date.parse("2026-12-09T18:30:00.000Z");
export const top = { parent_thread_id: null };

/**
 * Runs `body` with a fresh work folder, removed after. Its real path: git reports checkouts by
 * theirs, and macOS's temporary folder sits behind a link (/var is /private/var).
 */
export const inWorkFolder = (body: (work: string) => void) => {
  const work = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-box-work-")),
  );
  try {
    body(work);
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
};

export const git = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    stdio: "pipe",
  });

/** A repository at `repo` with an untracked `notes.md`. */
export const unsavedRepo = (repo: string) => {
  NodeFS.mkdirSync(repo, { recursive: true });
  git("init", "-q", repo);
  NodeFS.writeFileSync(NodePath.join(repo, "notes.md"), "unsaved\n");
};

/** The generated check, run by bash over `work`, as parsed; its exit code is not used. */
export const runCheck = (work: string, env: NodeJS.ProcessEnv = process.env) =>
  parseGitCheck(
    NodeChildProcess.spawnSync("bash", ["-c", gitCheckCommand("req-1", null, work)], {
      encoding: "utf8",
      env,
    }).stdout,
  );

export const untrackedIn = (state: ReturnType<typeof parseGitCheck>, repo: string) =>
  state?.changes.some((line) => line.startsWith(`${repo}: ?? notes.md`)) === true;
