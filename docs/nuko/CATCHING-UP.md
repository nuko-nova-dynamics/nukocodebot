# Catching Nuko up to upstream

The nightly routine runs around 4 AM local time in the Nuko checkout project. Its worker uses a separate Git worktree. Check the routine's last run on its Bot's page.

## Resolve a merge

1. Run `node scripts/nuko/catch-up.ts prepare` from the checkout with the Node version in `package.json`. It checks for active runs, fetches Nuko's main and both upstream branches, and prints the worktree path and any unresolved paths.
2. Work in that directory. For overlapping code, read each side's changes from the merge base and keep both sides' behavior. Keep Nuko's hand-written identity and service defaults. Combine catalog entries by key and keep each side's translations.
3. Keep dependencies from both sides of a manifest conflict. Use upstream main's lockfile as the starting point. Compare the migration manifest with both parents and preserve every migration ID and name. Stage each resolution.
4. Run `node scripts/nuko/catch-up.ts verify` from the original checkout. It finishes any remaining merges, reapplies branding, regenerates catalogs and the lockfile, and runs the checks and database upgrade test. Resolve any further paths it reports. If a check fails, fix the cause in the worktree and run verify again. The routine can retry verification up to three times.
5. Run `node scripts/nuko/catch-up.ts publish` from the original checkout after verification passes. It checks that the worktree still matches, pushes with a lease on main, and publishes the accepted upstream commits in the same push.

If the routine cannot finish, main stays where it was. The chief gets the failed step and can read the result and log path with `t3_bot_nuko_status`.

## Fallback and updates

The 6:30 AM local timer checks whether tonight already has a result. If it does, the timer exits. Otherwise it tries the clean path through prepare, verify and publish. If conflicts need a worker, it records the failed night for the chief.

The service updater checks the upstream commits included in main against the last published acceptance. On a new host it starts with the upstream pair from the first accepted catch-up. If either included commit is newer than the accepted history, the updater leaves the current build running and records the reason for the chief.
