# Catching Nuko up to upstream

The nightly routine runs around 4 AM local time in the Nuko checkout project. Its worker uses a separate Git worktree. Check the routine's last run on its Bot's page.

## Resolve a merge

1. Run `node scripts/nuko/catch-up.ts prepare` from the checkout with the Node version in `package.json`. It checks for active runs, fetches Nuko's main and upstream main, and prints the worktree path and any unresolved paths.
2. Work in that directory. For overlapping shared code, read each side's changes from the merge base and keep both sides' behavior. Keep Nuko's hand-written identity and service defaults. Combine catalog entries by key and keep each side's translations. If upstream main adds a file at a Nuko-owned Bot path listed in [the spec](./SPEC.md), the script keeps Nuko's version and reports the path. It drops and reports upstream additions inside owned Bot folders. Tell Julio which paths collided, even if the merge passes.
3. Keep dependencies from both sides of a manifest conflict. Use upstream main's lockfile as the starting point. Compare the migration manifest with both parents and preserve every migration ID and name. Stage each resolution.
4. Run `node scripts/nuko/catch-up.ts verify` from the original checkout. It finishes the merge, reapplies branding, regenerates catalogs and the lockfile, and runs the checks and database upgrade test. If a check fails, fix the cause in the worktree and run verify again. The routine can retry verification up to three times.
5. Run `node scripts/nuko/catch-up.ts publish` from the original checkout after verification passes. It checks that the worktree still matches, pushes with a lease on main, and publishes the accepted upstream main commit in the same push.

If the routine cannot finish, main stays where it was. The chief gets the failed step and can read the result and log path with `t3_bot_nuko_status`.

## Fallback and updates

The 6:30 AM local timer checks whether tonight already has a result. If it does, the timer exits. Otherwise it tries the clean path through prepare, verify and publish. If it finds changes at Nuko-owned Bot paths, it records them and wakes the chief to report them. If conflicts need a worker, it records the failed night for the chief and says whether tonight's routine skipped the merge (for example because another thread was running), failed at a step, or never reached the script.

The service updater and desktop publisher check the upstream main history included in Nuko main against the last published acceptance. Without a record, they use upstream main from the first accepted catch-up. Existing two-line records are read using their `main` field. Published Git records still include a `bots` field pointing to the same main commit so installed timers can read them. If the candidate includes newer upstream main history, the build is rejected.

If upstream main merges the old Bots history with its original commit IDs, updates may pause until the next catch-up accepts the new main.
