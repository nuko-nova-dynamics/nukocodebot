Run `scripts/nuko/catch-up.ts prepare` with the Node version pinned in `package.json`. Use the reported worktree for all edits.

If paths are unresolved, follow `docs/nuko/CATCHING-UP.md` in the checkout. Keep both sides' behavior and every migration ID and name. Stage your resolutions and run `verify`. It will report paths if the next merge also conflicts. If preparation is clean, run `verify` right away.

If verification fails, fix the cause in the worktree and verify again, at most three more times. Never edit a check, a test list, or the verdict to get a pass. Do not change files outside the worktree.

Run `publish` only after verification passes. Never push by hand. After publishing, end your reply with `NOTHING TO REPORT` on its own line. If the script skips because another thread is active, end the same way and let the fallback try later. If you cannot finish, leave main alone and report the failed step and what you need.
