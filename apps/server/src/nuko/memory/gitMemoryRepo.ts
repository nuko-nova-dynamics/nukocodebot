// oxlint-disable effecttsgo/node-builtin-import -- Local Git context repo invokes git and manages Bot memory files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

/** Local Git Context Repository for Bot memory files with safe argument-array execFile calls. */

class GitMemoryRepoError extends Schema.TaggedError<GitMemoryRepoError>()("GitMemoryRepoError", {
  cause: Schema.Unknown,
}) {}

export interface GitMemoryCommitResult {
  readonly committed: boolean;
  readonly sha: string | null;
  readonly changedFiles: ReadonlyArray<string>;
}

export interface GitMemoryCommitEntry {
  readonly sha: string;
  readonly date: string;
  readonly subject: string;
}

const GIT_AUTHOR_NAME = "Nuko Memory";
const GIT_AUTHOR_EMAIL = "memory@nuko.local";
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME,
  GIT_AUTHOR_EMAIL,
  GIT_COMMITTER_NAME: GIT_AUTHOR_NAME,
  GIT_COMMITTER_EMAIL: GIT_AUTHOR_EMAIL,
};

const toGitError = (cause: unknown): GitMemoryRepoError => new GitMemoryRepoError({ cause });

const runGit = (cwd: string, args: ReadonlyArray<string>): Promise<string> =>
  execFileAsync("git", [...args], {
    cwd,
    env: GIT_ENV,
    maxBuffer: 2 * 1024 * 1024,
  }).then((res) => res.stdout);

const isGitRepo = async (dir: string): Promise<boolean> => {
  try {
    const stat = await NodeFSP.stat(NodePath.join(dir, ".git"));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
};

/** Ensures the Bot memory folder is initialized as a local Git repository. */
export const initBotMemoryRepo = (dir: string): Effect.Effect<boolean> =>
  Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(dir, { recursive: true });
      if (!(await isGitRepo(dir))) {
        await runGit(dir, ["init", "-q"]);
        await runGit(dir, ["config", "user.name", GIT_AUTHOR_NAME]);
        await runGit(dir, ["config", "user.email", GIT_AUTHOR_EMAIL]);
      }
      const gitignorePath = NodePath.join(dir, ".gitignore");
      try {
        await NodeFSP.access(gitignorePath);
      } catch {
        await NodeFSP.writeFile(gitignorePath, "*.tmp\n*.lock\n.staging/\n", "utf8");
      }
      const status = (await runGit(dir, ["status", "--porcelain"])).trim();
      if (status !== "") {
        await runGit(dir, ["add", "-A"]);
        await runGit(dir, ["commit", "-q", "-m", "chore(memory): initialize bot memory repo"]);
      }
      return true;
    },
    catch: toGitError,
  }).pipe(Effect.orElseSucceed(() => false));

/** Commits pending changes in a Bot memory directory if dirty; returns null SHA if unchanged. */
export const commitBotMemoryChange = (
  dir: string,
  input: {
    readonly message: string;
    readonly paths?: ReadonlyArray<string> | undefined;
  },
): Effect.Effect<GitMemoryCommitResult> =>
  Effect.tryPromise({
    try: async () => {
      if (!(await isGitRepo(dir))) {
        await Effect.runPromise(initBotMemoryRepo(dir));
      }
      const targetPaths =
        input.paths !== undefined && input.paths.length > 0 ? [...input.paths] : ["."];
      await runGit(dir, ["add", "-A", "--", ...targetPaths]);
      const porcelain = (await runGit(dir, ["status", "--porcelain", "--", ...targetPaths])).trim();
      if (porcelain === "") {
        return { committed: false, sha: null, changedFiles: [] };
      }
      const changedFiles = porcelain
        .split(/\r?\n/u)
        .map((line) => line.slice(3).trim())
        .filter((entry) => entry !== "");
      const message =
        input.message.replace(/\s+/gu, " ").trim().slice(0, 200) || "chore(memory): update";
      await runGit(dir, ["commit", "-q", "-m", message]);
      const sha = (await runGit(dir, ["rev-parse", "HEAD"])).trim();
      return { committed: true, sha: sha || null, changedFiles };
    },
    catch: toGitError,
  }).pipe(
    Effect.orElseSucceed((): GitMemoryCommitResult => ({
      committed: false,
      sha: null,
      changedFiles: [],
    })),
  );

/** Lists recent commits in the Bot memory repository, newest first. */
export const listBotMemoryCommits = (
  dir: string,
  limit = 20,
): Effect.Effect<ReadonlyArray<GitMemoryCommitEntry>> =>
  Effect.tryPromise({
    try: async () => {
      if (!(await isGitRepo(dir))) return [];
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const out = await runGit(dir, ["log", `-n`, String(safeLimit), "--format=%H%x1f%aI%x1f%s"]);
      return out
        .trim()
        .split(/\r?\n/u)
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const [sha = "", date = "", subject = ""] = line.split("\x1f");
          return { sha, date, subject };
        });
    },
    catch: toGitError,
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<GitMemoryCommitEntry> => []));

/** Returns unified diff between two refs (defaulting to `HEAD~1..HEAD` or working tree diff). */
export const diffBotMemory = (
  dir: string,
  fromRef = "HEAD~1",
  toRef = "HEAD",
): Effect.Effect<string> =>
  Effect.tryPromise({
    try: async () => {
      if (!(await isGitRepo(dir))) return "";
      return await runGit(dir, ["diff", fromRef, toRef]);
    },
    catch: toGitError,
  }).pipe(Effect.orElseSucceed(() => ""));

/** Safely reverts a previously committed memory mutation, preserving full audit history. */
export const rollbackBotMemoryCommit = (
  dir: string,
  commitSha: string,
): Effect.Effect<{ readonly reverted: boolean; readonly revertSha: string | null }> =>
  Effect.tryPromise({
    try: async () => {
      if (!(await isGitRepo(dir))) return { reverted: false, revertSha: null };
      if (!/^[0-9a-f]{7,40}$/iu.test(commitSha.trim())) {
        return { reverted: false, revertSha: null };
      }
      await runGit(dir, ["revert", "--no-edit", commitSha.trim()]);
      const sha = (await runGit(dir, ["rev-parse", "HEAD"])).trim();
      return { reverted: true, revertSha: sha || null };
    },
    catch: toGitError,
  }).pipe(Effect.orElseSucceed(() => ({ reverted: false, revertSha: null })));
