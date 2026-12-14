// Upstream gives branch-name generation 20 seconds. Through the Codex relay a
// `codex exec` call measured 5.4 to 16.6 s on 2026-11-29 for a one-line prompt,
// so a real first message (with screenshots, next to title generation) often
// timed out and the worktree kept its temporary t3/<id> branch.
export const NUKO_BRANCH_NAME_TIMEOUT = "45 seconds";
