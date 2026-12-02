Run `~/.nuko/maintenance/catch-up.ts prepare` with the Node version pinned in `package.json`. That is the installed copy the catch-up timer runs; run `verify` and `publish` from it too, not from this checkout. Use the reported worktree for all edits.

Run every command in the foreground and wait for it to finish before you reply. Your reply ends this run, and a run that ends before `publish` finishes is recorded as failed.

Resolve any paths using `docs/nuko/CATCHING-UP.md` in that worktree. Keep Nuko-owned Bot files, both sides' shared behavior, and every migration ID and name. Never edit a translation catalog (`apps/*/src/i18n/translations/*.json`) by hand: `prepare` merges catalogs by key and `verify` regenerates them. If a catalog is still unresolved, take upstream main's version with `git checkout --theirs -- <file>`. Stage resolutions and run `verify`.

If verification fails, fix the cause in the worktree and verify again, at most three more times. A failed check reports only its exit status: to see the cause, run that command yourself in the worktree (for the changed-file checks, `vp run check:changed <base commit>`) and read its output. Never edit a check, a test list, or the verdict to get a pass. Do not change files outside the worktree.

Run `publish` only after verification passes. Never push by hand. Report any reported Bot paths to Julio. On other successful runs, end your reply with `NOTHING TO REPORT` on its own line. End the same way when `prepare` finds nothing to merge or says this cycle's catch-up already finished, and when the script skips because another thread is active or another maintenance job is running: the catch-up timer tries again within 30 minutes. If you cannot finish, leave main alone and report the failed step and what you need.
