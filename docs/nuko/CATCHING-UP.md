# Catching Nuko up to upstream

Nightly catch-up runs via `~/.nuko/maintenance/catch-up.ts` (installed copy, since a checkout may lag the running build) in a separate Git worktree.

The nightly run starts the catch-up routine's agent when the merge has unresolved paths or when verification fails. The agent resumes the same worktree with `prepare`, fixes the merge, then runs `verify` and `publish`. A cycle ends as failed only when no agent could be started or the agent it started failed. Running threads hold the catch-up back until the night's quiet time (`NUKO_UPDATE_QUIET_TIME`, 04:00 by default), then it goes ahead: it works in its own worktree and never restarts the server.

## Resolving a merge

1. Run `node scripts/nuko/catch-up.ts prepare` with the Node version in `package.json` to fetch `origin/main` and `upstream/main` and get the worktree path and unresolved paths.
2. In overlapping shared code, inspect both sides from the merge base and preserve both sides' behavior while keeping Nuko's identity and service defaults.
3. `preserveOwnedBots` in `scripts/nuko/merge.ts` keeps Nuko's files at owned Bot paths and drops upstream additions inside owned Bot folders. Always report colliding owned Bot paths to Julio even when verification passes.
4. Do not hand-edit translation catalogs (`apps/{web,mobile,desktop}/src/i18n/translations/*.json`); `verify` regenerates them. If a catalog conflict blocks staging, take `--theirs` and let `verify` regenerate.
5. For manifest conflicts, keep dependencies from both sides, start from upstream's lockfile, and preserve every SQLite migration ID and name from both parents. Stage all resolutions.
6. Run `node scripts/nuko/catch-up.ts verify` from the original checkout (`CHECK_CHANGED_TIMEOUT` in `service.env` overrides the 2-hour per-step ceiling). Retry up to 3 times if checks fail.
7. Run `node scripts/nuko/catch-up.ts publish` from the original checkout after verification passes. Never push or update `nuko-catch-up-accepted` by hand.

## Manual acceptance escape hatch

After a reviewed PR merges upstream commits onto Nuko `main` outside nightly catch-up, publish the acceptance record on a Nuko host without pulling newer upstream commits:

```sh
~/.nuko/maintenance/nightly.sh accept
# or: node ~/.nuko/maintenance/catch-up.ts accept
```

If upstream `main` ever merges the old Bots history with its original commit IDs, updates pause until the next catch-up accepts the new `main`.
