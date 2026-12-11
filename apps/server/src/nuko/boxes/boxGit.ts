/**
 * Where provisioning clones a project on the box: `<BOX_WORK>/<request>/<repository>`, or
 * `<BOX_WORK>/<request>-try-<n>/<repository>` when a clone was retried.
 */
const BOX_WORK = "/data/home/work";

const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Lists, for each checkout under the request's work folder (and the thread's own worktree), every
 * worktree's `git status --porcelain`, the commits on no remote (`HEAD` and every branch), and the
 * stash. Each line carries a tag, so the answer parses without trusting git's wording; a missing
 * `@@DONE` means the check did not finish.
 */
export const gitCheckCommand = (requestId: string, worktreePath: string | null) => {
  const request = requestId.replace(/[^A-Za-z0-9_-]/g, "");
  // A retried clone works in its own folder, so the check covers every try, and a clone folder
  // can start with a dot (a repository named `.github`).
  const roots = [`${BOX_WORK}/${request}`, `${BOX_WORK}/${request}-try-*`].flatMap((dir) => [
    `${dir}/*`,
    `${dir}/.[!.]*`,
  ]);
  const extra = worktreePath === null ? "" : ` ${shellWord(worktreePath)}`;
  return [
    "seen=' '",
    `for d in ${roots.join(" ")}${extra}; do`,
    // A workspace that is not a checkout (a scratch folder): its files go in the archive's list.
    '  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) || { [ -d "$d" ] && find "$d" -maxdepth 3 -type f 2>/dev/null | head -50 | sed "s/^/F /"; continue; }',
    '  common=$(cd "$top" && cd "$(git rev-parse --git-common-dir)" && pwd)',
    '  case "$seen" in *" $common "*) continue;; esac',
    '  seen="$seen$common "',
    '  echo "@@REPO $top"',
    '  git -C "$top" worktree list --porcelain 2>/dev/null | sed -n "s/^worktree //p" | while read -r w; do',
    '    git -C "$w" status --porcelain 2>&1 | sed "s|^|S $w: |"',
    // A detached worktree's HEAD is on no branch, so the branch log below misses it.
    '    git -C "$w" log --oneline HEAD --not --remotes 2>&1 | head -50 | sed "s/^/C /"',
    "  done",
    '  git -C "$top" log --oneline HEAD --branches --not --remotes 2>&1 | head -50 | sed "s/^/C /"',
    '  git -C "$top" stash list 2>&1 | head -20 | sed "s/^/T /"',
    "done",
    "echo @@DONE",
  ].join("\n");
};

export interface BoxGitState {
  readonly repositories: ReadonlyArray<string>;
  /** Changed or untracked files, as `<worktree>: <porcelain line>`. */
  readonly changes: ReadonlyArray<string>;
  /** Commits on no remote. */
  readonly unpushed: ReadonlyArray<string>;
  readonly stashes: ReadonlyArray<string>;
  /** Files in a workspace that is not a checkout; listed in the archive, not counted as lost. */
  readonly files: ReadonlyArray<string>;
}

/** The check's answer, or null when it did not finish. */
export const parseGitCheck = (stdout: string): BoxGitState | null => {
  const lines = stdout.split("\n");
  if (!lines.some((line) => line.trim() === "@@DONE")) return null;
  const pick = (prefix: string) =>
    lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  return {
    repositories: pick("@@REPO "),
    changes: pick("S "),
    unpushed: [...new Set(pick("C "))],
    stashes: pick("T "),
    files: pick("F "),
  };
};

/** What deleting the box would lose, in a sentence, or null when nothing would be lost. */
export const lostWork = (state: BoxGitState) => {
  const parts = [
    state.changes.length > 0 ? `${state.changes.length} uncommitted or untracked file(s)` : null,
    state.unpushed.length > 0 ? `${state.unpushed.length} commit(s) on no remote` : null,
    state.stashes.length > 0 ? `${state.stashes.length} stash entr(ies)` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(", ");
};

/** The git state as plain text, for the archive. */
export const formatGitState = (state: BoxGitState) =>
  [
    `Repositories: ${state.repositories.join(", ") || "none"}`,
    "",
    "Uncommitted or untracked:",
    ...(state.changes.length === 0 ? ["  none"] : state.changes.map((line) => `  ${line}`)),
    "",
    "Commits on no remote:",
    ...(state.unpushed.length === 0 ? ["  none"] : state.unpushed.map((line) => `  ${line}`)),
    "",
    "Stash:",
    ...(state.stashes.length === 0 ? ["  none"] : state.stashes.map((line) => `  ${line}`)),
    "",
    "Files in a workspace that is not a checkout (not kept):",
    ...(state.files.length === 0 ? ["  none"] : state.files.map((line) => `  ${line}`)),
    "",
  ].join("\n");
