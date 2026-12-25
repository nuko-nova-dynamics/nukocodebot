Run `~/.nuko/maintenance/catch-up.ts prepare` with the Node version pinned in `package.json`, and run `verify` and `publish` the same way. That installed copy matches the running Nuko build. Use the reported worktree for all edits.

`prepare` also continues a merge an earlier agent left tonight. When its JSON says `"verified":true`, that merge already passed `verify` as it stands: go on with `review`.

Run every command in the foreground and wait for it to finish before you reply. Your reply ends this run, and a run that ends before `publish` finishes is recorded as failed.

Resolve any paths using `docs/nuko/CATCHING-UP.md` in that worktree. Keep Nuko-owned Bot files, both sides' shared behavior, and every migration ID and name. Never edit a translation catalog (`apps/*/src/i18n/translations/*.json`) by hand: `prepare` merges catalogs by key and `verify` regenerates them. If a catalog is still unresolved, take upstream main's version with `git checkout --theirs -- <file>`. Stage resolutions and run `verify`. If `publish` says Nuko main moved and left unresolved paths, resolve them the same way, then run `verify` and `publish` again.

This host runs every Bot. Never run an install (`vp i`, `pnpm install`), `check:changed`, `vp test` or Vitest, a build, or a full suite on it, not even one test file: one such run took this host and every Bot down. `verify` sends them away: the build hosts in `NUKO_BUILD_HOSTS` regenerate the merge, and the Mac, instabox boxes or GitHub run the checks.

When `verify` or `publish` says "GitHub tests this merge now", your work is done for now: end your turn with `NOTHING TO REPORT`. The timer reads the result and goes on, with a new agent if one is needed. Do not wait for it, and do not change the worktree.

If verification fails, fix the cause in the worktree and verify again, at most three more times. Read the cause in `verify`'s output, which ends with the failed step and the end of its log, and in the full logs of the last runs under `~/.nuko/test-shards/runs/`. Never edit a check, a test list, or the verdict to get a pass. Do not change files outside the worktree.

After `verify` passes, run `review`. It prints JSON naming the verified commit, a fingerprint of the listing, and the paths you resolved or edited by hand, each with the commits to diff it against. Paths you took whole from one side and files `verify` regenerates are not listed. When `needsReview` is true, have Codex review your resolution before you publish:

- Start the review with `delegate_task`: `role: "review"`, `isolation: "shared"`, provider `codex_px`, its latest Astra model from `orchestrator_capabilities` (`gpt-6.3-astra` today), `reasoningEffort: "medium"`. Use a new `delegate_task` for each round.
- Brief: review only, do not edit, commit, push, or start subagents; the worktree path; for each listed path, `git diff <commit> <verified commit> -- <path>` against every listed commit; the intent (keep both sides' behavior, Nuko's identity and owned Bot files, every migration ID and name). Ask for `VERDICT: APPROVE or CHANGES` and findings as `S1 [blocker|should|nit] <file>:<line> <claim>. Fix: <suggestion>`, where blocker = the resolution breaks behavior or the build, should = a real bug or behavior one side intended that the resolution dropped, nit = the rest.
- Check each finding yourself. Fix blockers and shoulds you agree with in the worktree, then run `verify` again. Round 2 checks only those fixes and the open findings. Stop after round 3, or earlier when a round leaves no blocker or should open.
- Record the last round: `review --commit <the verified commit that round reviewed> --fingerprint <the fingerprint from the listing that round reviewed> --verdict <APPROVE|CHANGES> --round <n> --blockers <open> --shoulds <open> --provider codex_px --model <model> --effort medium --task <taskId>`.

`publish` refuses while a listed path has no recorded review of its current contents, or the review left a blocker open. A change to a listed path after the review, including your own fix, `verify`, or a newer Nuko main that `publish` merges, needs a new round on the new verified commit and a new record. If no round is left for that, do not publish: leave the merge in the worktree and report the open findings.

Run `publish` only after verification passes. Never push by hand. Report any reported Bot paths to the owner. On other successful runs, end your reply with `NOTHING TO REPORT` on its own line. End the same way when `prepare` finds nothing to merge or says this cycle's catch-up already finished, and when the script skips because another thread is active, another maintenance job is running, or no build host, Mac, box or GitHub can take the work. If you cannot finish, leave main alone and report the failed step and what you need.

Either way the catch-up timer continues this merge every 30 minutes until 7:00 AM, for up to 6 tries: it runs the failed step again without an agent, and starts an agent when that step passes or fails for another cause. The next night starts a new merge. Never tell the owner to restart the catch-up or edit its files.
