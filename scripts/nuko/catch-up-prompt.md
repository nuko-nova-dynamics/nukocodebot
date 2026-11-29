Run `scripts/nuko/catch-up.ts prepare` with the Node version pinned in `package.json`. Use the reported worktree for all edits.

Resolve any paths using `docs/nuko/CATCHING-UP.md`. Keep Nuko-owned Bot files, both sides' shared behavior, and every migration ID and name. Stage resolutions and run `verify`.

If verification fails, fix the cause in the worktree and verify again, at most three more times. Never edit a check, a test list, or the verdict to get a pass. Do not change files outside the worktree.

Run `publish` only after verification passes. Never push by hand. Report any reported Bot paths to Julio. On other successful runs, end your reply with `NOTHING TO REPORT` on its own line. If the script skips because another thread is active, end the same way and let the fallback try later. If you cannot finish, leave main alone and report the failed step and what you need.
