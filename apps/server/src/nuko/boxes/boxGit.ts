/** Where provisioning clones a project on the box: `<BOX_WORK>/<request>/<repository>`. */
const BOX_WORK = "/data/home/work";

const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Tracked files an agent harness rewrites by itself when a session starts (Claude Code drops a
 * plugin line from `.claude/settings.json`), so every worker box ends with them changed. A change
 * there alone is not work: the delete records its diff in the archive and goes on.
 */
const HARNESS_CHURN: ReadonlyArray<string> = [".claude/settings.json"];

/** `<worktree>: <XY> <path>` for a tracked file changed in place (not added, deleted or renamed). */
const isHarnessChurn = (change: string) => {
  const match = /^.*?: ([ M][ M]) (.+)$/u.exec(change);
  return match !== null && match[1] !== "  " && HARNESS_CHURN.includes(match[2]!);
};

/**
 * Lists, for each checkout in the request's work folders (its own and each clone retry's, dot-named
 * folders too) and the thread's worktree, every worktree's `git status --porcelain`, the commits on
 * no remote, and the stash, each line tagged. `@@DONE` comes only when every git probe answered.
 */
export const gitCheckCommand = (
  requestId: string,
  worktreePath: string | null,
  workRoot = BOX_WORK,
) => {
  const request = shellWord(`${workRoot}/${requestId.replace(/[^A-Za-z0-9_-]/g, "")}`);
  const folders = [request, `${request}-try-*`];
  // A glob that matches nothing stays a literal word, which the loop skips.
  const roots = folders.flatMap((folder) =>
    ["*", ".[!.]*", "..?*"].map((name) => `${folder}/${name}`),
  );
  const extra = worktreePath === null ? "" : ` ${shellWord(worktreePath)}`;
  return [
    "seen=' '",
    "ok=1",
    // A clone named `.` before cloneFolder refused it sits in the work folder itself.
    "set --",
    `for r in ${folders.join(" ")}; do [ -e "$r/.git" ] && set -- "$@" "$r"; done`,
    `for d in "$@" ${roots.join(" ")}${extra}; do`,
    // A workspace that is not a checkout (a scratch folder): its files go in the archive's list.
    // One with git metadata that git cannot read (a broken config) fails the check instead.
    '  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) || { if [ -e "$d/.git" ]; then ok=0; elif [ -d "$d" ]; then find "$d" -maxdepth 3 -type f 2>/dev/null | head -50 | sed "s/^/F /"; fi; continue; }',
    '  common=$(cd "$top" && cd "$(git rev-parse --git-common-dir)" && pwd) || { ok=0; continue; }',
    '  case "$seen" in *" $common "*) continue;; esac',
    '  seen="$seen$common "',
    '  echo "@@REPO $top"',
    '  trees=$(git -C "$top" worktree list --porcelain) || { ok=0; continue; }',
    "  while read -r w; do",
    // A worktree whose folder is gone holds nothing.
    '    [ -d "$w" ] || continue',
    '    out=$(git -C "$w" status --porcelain --untracked-files=normal) || { ok=0; continue; }',
    '    [ -z "$out" ] || printf "%s\\n" "$out" | sed "s|^|S $w: |"',
    // What a harness rewrites on its own (`HARNESS_CHURN`): its diff goes in the archive.
    `    git -C "$w" diff HEAD -- ${HARNESS_CHURN.map(shellWord).join(" ")} 2>/dev/null | head -200 | sed "s|^|P $w: |"`,
    // An unborn HEAD (a clone of an empty repository) has no commits to lose. A detached
    // worktree's HEAD is on no branch, so the branch log below misses it.
    '    git -C "$w" rev-parse -q --verify HEAD >/dev/null || continue',
    '    out=$(git -C "$w" log --oneline -n 50 HEAD --not --remotes) || { ok=0; continue; }',
    '    [ -z "$out" ] || printf "%s\\n" "$out" | sed "s/^/C /"',
    "  done <<EOF",
    '$(printf "%s\\n" "$trees" | sed -n "s/^worktree //p")',
    "EOF",
    '  out=$(git -C "$top" log --oneline -n 50 --branches --not --remotes) || { ok=0; continue; }',
    '  [ -z "$out" ] || printf "%s\\n" "$out" | sed "s/^/C /"',
    '  out=$(git -C "$top" stash list -n 20) || { ok=0; continue; }',
    '  [ -z "$out" ] || printf "%s\\n" "$out" | sed "s/^/T /"',
    "done",
    '[ "$ok" = 1 ] && echo @@DONE',
  ].join("\n");
};

export interface BoxGitState {
  readonly repositories: ReadonlyArray<string>;
  /** Changed or untracked files, as `<worktree>: <porcelain line>`. */
  readonly changes: ReadonlyArray<string>;
  /** Harness rewrites (`HARNESS_CHURN`), as status lines: archived with their diff, never lost. */
  readonly churn: ReadonlyArray<string>;
  /** Their diff, as `<worktree>: <diff line>`. */
  readonly churnDiff: ReadonlyArray<string>;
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
  const changed = pick("S ");
  return {
    repositories: pick("@@REPO "),
    changes: changed.filter((change) => !isHarnessChurn(change)),
    churn: changed.filter(isHarnessChurn),
    churnDiff: pick("P "),
    unpushed: [...new Set(pick("C "))],
    stashes: pick("T "),
    files: pick("F "),
  };
};

/**
 * What deleting the box would lose, in a sentence, or null when nothing would be lost. Harness
 * churn counts only for a delete that does not archive its diff (`churnArchived` false).
 */
export const lostWork = (state: BoxGitState, churnArchived = false) => {
  const changed = state.changes.length + (churnArchived ? 0 : state.churn.length);
  const parts = [
    changed > 0 ? `${changed} uncommitted or untracked file(s)` : null,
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
    "Rewritten by the agent harness (not kept; diff below):",
    ...(state.churn.length === 0 ? ["  none"] : state.churn.map((line) => `  ${line}`)),
    ...state.churnDiff.map((line) => `    ${line}`),
    "",
    "Files in a workspace that is not a checkout (not kept):",
    ...(state.files.length === 0 ? ["  none"] : state.files.map((line) => `  ${line}`)),
    "",
  ].join("\n");
