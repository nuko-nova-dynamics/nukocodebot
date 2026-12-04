# Catching Nuko up to upstream

Nuko catches up once a night. A timer starts at 1 AM local time and runs every 30 minutes until 7 AM, so a run that skips because a thread is busy tries again; it does nothing once the night's catch-up has finished. The catch-up routine in the Nuko checkout project also runs at 4 AM local time. Its workers run the installed scripts in `~/.nuko/maintenance`, the same copy as the timer, since the checkout's files can be older than the running build, and they work in a separate Git worktree. Check the routine's runs on its Bot's page.

## Resolve a merge

1. Run `node scripts/nuko/catch-up.ts prepare` from the checkout with the Node version in `package.json`. It checks for active runs, fetches Nuko's main and upstream main, and prints the worktree path and any unresolved paths. If Nuko already accepted upstream main's tip, it prints that there is nothing to merge and finishes the cycle.
2. Work in that directory. For overlapping shared code, read each side's changes from the merge base and keep both sides' behavior. Keep Nuko's hand-written identity and service defaults. If upstream main adds a file at a Nuko-owned Bot path listed in [the spec](./SPEC.md), the script keeps Nuko's version and reports the path. It drops and reports upstream additions inside owned Bot folders. Tell Julio which paths collided, even if the merge passes.
3. The script merges translation catalogs (web, mobile and desktop) by key and keeps each entry whole. When both sides changed the same translation, upstream's wins unless Nuko's is the rebranded copy of it. Do not edit catalogs by hand; verify regenerates them, which drops keys the merged source no longer uses and adds new ones.
4. Keep dependencies from both sides of a manifest conflict. Use upstream main's lockfile as the starting point. Compare the migration manifest with both parents and preserve every migration ID and name. Stage each resolution.
5. Run `node scripts/nuko/catch-up.ts verify` from the original checkout. It finishes the merge, reapplies branding, regenerates catalogs and the lockfile, and runs the checks and database upgrade test. Each changed-file check step may take two hours (`CHECK_CHANGED_TIMEOUT` in `service.env` overrides it), because a merge's tests run long on a machine busy with other work. If a check fails, fix the cause in the worktree and run verify again. The routine can retry verification up to three times.
6. Run `node scripts/nuko/catch-up.ts publish` from the original checkout after verification passes. It checks that the worktree still matches, pushes with a lease on main, and publishes the accepted upstream main commit in the same push. If Nuko main moved while the merge verified, publish merges the new main into the merge, verifies again, and pushes with a lease on the new main; it never forces over main's new commits. A merge of the new main with conflicts goes back to the agent like any other. After three such moves in one catch-up it stops and records why.

If a catch-up cannot finish, main stays where it was. The chief gets the failed step and can read the result and log path with `t3_bot_nuko_status`. A failed night is retried the next night.

## The timer

Each timer run checks whether the night already has a result. If not, it tries the clean path through prepare, verify and publish. A run that finds a busy thread or another maintenance job skips quietly and tries again 30 minutes later; so does a routine run that skips.

When conflicts need an agent, the timer asks the Nuko server to start a run of the catch-up routine, the same worker a scheduled run gets, and exits so the worker can take the maintenance lock. A paused routine is not started. Later timer runs leave the worker alone while it runs. Once it ends without finishing, the timer starts it again only if it skipped. It records a failure for the chief when the worker failed or stopped partway, or when four starts in a night produced no run. After four starts whose last one skipped, it waits for the next night without a failure. If the worker resolved every path but verification did not pass, the timer verifies once more itself and records the result.

If it finds changes at Nuko-owned Bot paths, it records them and wakes the chief to report them.

Installing with `--catch-up` sets up the timer; the service updater keeps an installed timer's schedule current.

## Updates

The service updater and desktop and iOS publishers check the upstream main history included in Nuko main against the last published acceptance. Without a record, they use upstream main from the first accepted catch-up. Existing two-line records are read using their `main` field. Published Git records still include a `bots` field pointing to the same main commit so installed timers can read them. If the candidate includes newer upstream main history, the build is rejected.

After a reviewed PR merges upstream commits onto Nuko main outside the nightly catch-up, run `~/.nuko/maintenance/nightly.sh accept` (or `node ~/.nuko/maintenance/catch-up.ts accept` with the pinned Node version) on a Nuko host. It runs the catch-up verification suite on current `origin/main` without merging newer upstream commits, ignores the night window, cycle guard, and active-thread check, and publishes only the acceptance record on `refs/heads/nuko-catch-up-accepted`.

If upstream main merges the old Bots history with its original commit IDs, updates may pause until the next catch-up accepts the new main.
