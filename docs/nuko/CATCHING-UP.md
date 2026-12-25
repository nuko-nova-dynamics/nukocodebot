# Catching Nuko up to upstream

Nightly catch-up runs via `~/.nuko/maintenance/catch-up.ts` (installed copy, since a checkout may lag the running build) in a separate Git worktree.

The nightly run starts the catch-up routine's agent when the merge has unresolved paths or when verification fails. The agent resumes the same worktree with `prepare`, fixes the merge, then runs `verify` and `publish`. Running threads hold the catch-up back until the night's quiet time (`NUKO_UPDATE_QUIET_TIME`, 04:00 by default), then it goes ahead: it works in its own worktree and never restarts the server.

### When a night fails

A failed cycle stays open to the timer. Each later run that night continues the prepared merge from the step that failed, without a model: it verifies again, or goes straight to `publish` when `verify` already passed. It starts an agent only when that step passes and the merge still needs one (a Codex review, for example), or when the cause changed, and at most 4 agents work on one cycle. After 6 tries, or at the 7:00 AM run, the cycle stops: `last.json` gets `"gaveUp": true` and a reason that says what it needs, and the chief gets a second notice. Once that is fixed, `~/.nuko/maintenance/nightly.sh` on the catch-up host continues the same merge. The next night's first run deletes it and starts a new one.

- When no Mac and no instabox box can run the checks, GitHub tests the merge ("Checks on GitHub" in `scripts/nuko/README.md`). The run ends as `skipped` with a link, later runs look for the result, and waiting for it doesn't count as a try. `prepared.json` holds the run as `github`.
- A run that finds the maintenance lock taken waits up to 10 minutes for it.
- A run that does nothing ends as `skipped` with its reason, in its log, in `last-skip.json`, and in `t3_bot_nuko_status` as `catchUpSkip`.
- `tries.json` counts the cycle's tries, and `agents.json` lists its agents and what each was started for.

## Resolving a merge

1. Run `node scripts/nuko/catch-up.ts prepare` with the Node version in `package.json` to fetch `origin/main` and `upstream/main` and get the worktree path and unresolved paths.
2. In overlapping shared code, inspect both sides from the merge base and preserve both sides' behavior while keeping Nuko's identity and service defaults.
3. `preserveOwnedBots` in `scripts/nuko/merge.ts` keeps Nuko's files at owned Bot paths and drops upstream additions inside owned Bot folders. Always report colliding owned Bot paths to the owner even when verification passes.
4. Do not hand-edit translation catalogs (`apps/{web,mobile,desktop}/src/i18n/translations/*.json`); `verify` regenerates them. If a catalog conflict blocks staging, take `--theirs` and let `verify` regenerate.
5. For manifest conflicts, keep dependencies from both sides, start from upstream's lockfile, and preserve every SQLite migration ID and name from both parents. Stage all resolutions.
   A new upstream workflow that asks for a Blacksmith runner gets the same `runs-on` expression as upstream's other jobs, or a `pingdotgg/t3code` check when it needs upstream's accounts.
6. Run `node scripts/nuko/catch-up.ts verify` from the original checkout (`CHECK_CHANGED_TIMEOUT` in `service.env` overrides the 2-hour per-step ceiling). Retry up to 3 times if checks fail.
7. Run `node scripts/nuko/catch-up.ts review`. It lists every path resolved or edited by hand since `prepare`, with the commits to diff it against. A conflicted path whose result equals one parent's version (taken whole from one side) and files `verify` regenerates (translation catalogs, `pnpm-lock.yaml`) are not listed. If it lists any, have Codex (the newest Astra, medium effort) review that resolution diff, fix its blockers, verify again, and record the last round with `review --commit <reviewed commit> --fingerprint <listing fingerprint> --verdict <APPROVE|CHANGES> --round <n> --blockers <open> --shoulds <open> --provider <id> --model <id> --effort <level> [--task <id>]`.
8. Run `node scripts/nuko/catch-up.ts publish` from the original checkout after verification passes. Never push or update `nuko-catch-up-accepted` by hand.

`publish` refuses a merge with hand-resolved paths unless a recorded review covers their current contents (a hash of the paths' modes and contents at the verified commit) and left no blocker open. `review` refuses to record a round whose `--fingerprint` is not the current listing's, or whose `--commit` held other contents at those paths. A merge with no hand-resolved paths publishes as before. The published run's `last.json` carries `handResolved` and the accepted `review` (verdict, round, open blockers and shoulds, provider, model, effort), and its log names them.

## When an update cannot roll back

Before it switches builds, the updater migrates a copy of the database with the new build and makes the installed build reopen that copy. A failed update switches back to the installed build, so a build that refuses the migrated database would leave nothing that starts. When the installed build refuses, the update stops at "Test migration on a copy of the database" and changes nothing.

`verify` runs the same check before a catch-up can publish: Nuko `main` from before the merge, and the build installed on the catch-up host, must each reopen the database the merge migrates, and the pre-merge server must start on it. A merge that fails this must not reach `main`.

A host that is further behind than the catch-up host can still be refused. Install an earlier commit of `main` that its build can reopen, one that was `main`'s tip, then let the next run continue to the tip:

```sh
~/.nuko/maintenance/update.sh --commit <full commit id>
```

Candidates are the commits just before each migration change, newest first: `git log --first-parent --format=%H <installed>..origin/main -- apps/server/src/persistence/Migrations.ts` lists the changes, and the first parent of each is a candidate. A host whose installed updater predates `--commit` runs the script from a checkout of current `main` instead, with the service's environment and Node:

```sh
m=~/.nuko/maintenance; source "$m/runtime.sh"; nuko_load_service_env
node=$(nuko_maintenance_node "$m")
repo=$("$node" -p "JSON.parse(require('node:fs').readFileSync('$m/config.json', 'utf8')).repo")
"$node" <checkout of main>/scripts/nuko/service.ts update --repo "$repo" --commit <full commit id>
```

`--repo` must be the host's own checkout from `config.json`: the installed builds are its worktrees, and the update removes the oldest one after it switches.

Never make a build accept another build's migrations by a closed list of names. 256b168 accepted upstream's migrations after 126 only as an exact prefix of the five it knew (127 to 131), so it refused the database of the next catch-up, which added 132 and 133, and no host could install that catch-up. A build must start on a ledger where a newer build recorded later migrations; `Migrations.test.ts` ("still starts after a newer build recorded a later V2 migration") holds that.

## Manual acceptance escape hatch

After a reviewed PR merges upstream commits onto Nuko `main` outside nightly catch-up, publish the acceptance record on a Nuko host without pulling newer upstream commits:

```sh
~/.nuko/maintenance/nightly.sh accept
# or: node ~/.nuko/maintenance/catch-up.ts accept
```

If upstream `main` ever merges the old Bots history with its original commit IDs, updates pause until the next catch-up accepts the new `main`.

## On GitHub Actions

The local catch-up timer on the catch-up host is the primary nightly trigger; it starts from 1:00 AM and retries every 30 minutes until 7:00 AM local time. `.github/workflows/nuko-catch-up.yml` runs the same catch-up later on GitHub-hosted runners as a backstop (9:15 AM Eastern), through `scripts/nuko/catch-up-ci.ts`. Each job runs `catch-up.ts` in a sandbox (bare origin and upstream clones beside the checkout):

1. `merge` runs `prepare --no-install` (no install, no secrets). A clean merge goes to `verify`; conflicts go to `resolve`.
2. `resolve` (environment `catch-up`) joins the tailnet as `tag:ci-catchup`, runs `prepare --no-install` again, and has Claude Code resolve the conflicts with file tools only (no shell, no project settings, hooks or MCP servers), through the model proxy. The agent runs in Claude Code's restricted mode on a copy of the checkout without `.git`, and only the paths it was asked to resolve are copied back. The review model (Astra, medium effort, through the proxy's Responses API with no tools) then reviews the diffs of the hand-resolved paths, up to 3 rounds, as in step 7 above. Models default to the newest `claude-opus-*` and `gpt-*-astra` the proxy lists; the `agent-model` and `review-model` inputs or the `CATCHUP_AGENT_MODEL` and `CATCHUP_REVIEW_MODEL` variables override them.
3. `verify` runs on Linux and macOS with no secrets and read-only cache access (other jobs use none): `prepare`, the resolved merge taken whole, then `verify`. It installs, regenerates, and runs every check on the runner.
4. `push` (environment `catch-up`, GitHub App token) pushes only when the verified commit is the merge from step 1 or 2, or one regeneration commit on top of a merge with the same tree that changes only the lockfile, the translation catalogs, and files exactly as `scripts/lib/nuko/rebrand.ts` rewrites them; both platforms verified the same tree; the reviewed paths are unchanged; and upstream main still contains the merged commit. It pushes `main` and the acceptance record in one atomic push with leases. When main moved during the run, it pushes nothing and the next run starts over.

A dry run (`dry-run` input) runs everything, then prints the push instead of making it; its push job gets no environment, so it holds no token. The `upstream-ref` input merges an earlier upstream commit than main's tip. A scheduled run records the night in the acceptance record and the Actions `merge` job finds nothing to merge and skips the rest when that night was already accepted, even if upstream main has newer commits; a manual dispatch always runs. If the local run failed or did not run that night, the backstop runs and whichever run pushes first wins.
