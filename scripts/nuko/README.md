# Nuko host operations

## Linux / macOS service install

Run `scripts/nuko/install-service.sh` from a permanent Nuko checkout (add `--catch-up` on the single host that publishes nightly upstream catch-ups; it installs and enables the local catch-up timer, the primary nightly trigger, while the GitHub Actions schedule is only a backstop). A Linux host that runs `nightly.sh accept` needs `pkg-config` and `libsecret-1-dev` (Debian and Ubuntu), as CI does: the desktop tests compile the browser secret helper against libsecret. The server binds loopback `:4773`. On Linux, enable user lingering so the service survives sign-out. Mark an active Bot as chief before setting up the catch-up routine (`node scripts/nuko/install-routine.ts` sets up only the routine).

Configuration lives in `~/.nuko/service.env` (mode `600`, literal `KEY=value` per line; see [`service.env.example`](service.env.example)):

- Set absolute `PATH` containing `claude` and `codex`, `NUKO_NODE` (optional, used while it is the exact `engines.node`), `VITE_PLUS_BIN_DIR` if `vp` is outside `~/.local/share/vite-plus/bin`, `NUKO_RELEASE_INTERVAL_HOURS` (default `6`), `NUKO_UPDATE_QUIET_TIME` (default `04:00` local), and `CHECK_CHANGED_TIMEOUT`.
- Memory endpoints: `NUKO_HINDSIGHT_{URL,API_KEY,SHARED_BANK,BANK_PREFIX,BOT_BANKS}`, `NUKO_HONCHO_{URL,API_KEY,WORKSPACE,USER_PEER}`, `NUKO_GRAPHITI_{URL,API_KEY}`.
- Phone access over Tailscale (use the service's pinned Node):

```sh
node "$HOME/.nuko/current/apps/server/dist/bin.mjs" pair --base-dir "$HOME/.nuko" --tailscale
```

### Building on another machine

The scheduled update and both app publishers take the newest commit on Nuko main whose required checks passed (`requiredStatuses` in `.github/nuko-merge.json`), ahead of what is installed. They read the results with `gh`, so each of these hosts needs `gh` signed in. When nothing newer passed, or GitHub can't be read, they do nothing, say why in the log, and look again on the next run. A tap on Update and `update.sh --commit <id>` install the commit they name.

A host that runs Bots should not build Nuko: the build takes 4 to 9 GB of memory for a few minutes. Set `NUKO_BUILD_HOSTS` to SSH destinations, in order (for example `NUKO_BUILD_HOSTS=builder1 builder2`), and the update asks them for the build instead of making it:

- The update sends `remote-build.sh` (with `runtime.sh` and `build-manifest.ts`) to the first host over `ssh -o BatchMode=yes`. The host fetches the commit from this host's `origin` URL, installs and builds it once in `~/.cache/nuko-builds/<commit>` (kept for every machine that asks, newest three and anything used in two days), and prints the hash of its manifest: every file's SHA-256 and executable bit and every symlink's target.
- The update copies that folder into the candidate checkout with `rsync --link-dest` against the running build, so unchanged files become hard links and only changes cross the network. It hashes its whole copy the same way and installs it only if the hashes agree. Then the usual migration test on a copy of the database, backup, restart and rollback run as before.
- The installed updater is the one from the running build, so the setting takes effect only once that build includes this feature. On a host that runs an older build, install the new maintenance scripts first, from a checkout of a main that has them, so the next update does not build here:

  ```sh
  node --input-type=module -e 'const [checkout, repo] = process.argv.slice(1); const m = await import(`${checkout}/scripts/nuko/maintenance.ts`); m.refreshMaintenance(`${process.env.HOME}/.nuko`, checkout, repo)' <checkout> "$(node -p 'require(process.env.HOME + "/.nuko/maintenance/config.json").repo')"
  ```

- A build host must run the same OS and CPU architecture and have fnm (Linux) or mise (macOS) and Vite+, and must be able to fetch `origin`. A host that cannot answer, cannot build for this machine, or drops the copy gives way to the next one; a host that fails the build fails the update.
- Every host installs the exact Node that `package.json` pins when it lacks it, without changing its default: with fnm on Linux, with mise on macOS, and from nodejs.org after a SHA-256 check on Windows. `NUKO_NODE` is used when it is that version. A host that cannot install it is named in the reason.
- A build host keeps a run's temporary files in its build cache, not in `/tmp`, and deletes them when the run ends.
- When no build host answers, the run skips and the next 10-minute run asks again. After 2 hours without an answer the run fails, which sends the chief Bot the maintenance failure notice; the commit then waits for a newer main, the next day, or a tap on Update. The host never builds by itself while `NUKO_BUILD_HOSTS` is set.
- After a catch-up is published, the 10-minute runs read GitHub's result for that commit until it is final. If a required check failed, the chief Bot gets one notice with the failed jobs' names. The commit stays published, and scheduled updates skip it.
- Unset `NUKO_BUILD_HOSTS` to build on the host itself again.
- The setting also keeps the catch-up's heavy work off the host. `verify` sends the merge to the first build host as a diff from Nuko main, which regenerates the lockfile, branding and catalogs there (`remote-build.sh regenerate`) and sends back the change. The checks run only on the Mac or instabox boxes; when none of them can, the run skips and the timer tries again, as `accept` does. The live-database upgrade check is left to the update, which runs it on the copied build before it switches, so the database never leaves the host. `prepare` rebrands with the installed build instead of installing.

Read outcomes from `~/.nuko/{catch-up,update}/last.json` or via `t3_bot_nuko_status`. Dry-run/sandbox rehearsals: `nightly.sh --dry-run`, `nightly.sh accept --dry-run`, `update.sh --dry-run`, or `--sandbox <dir> --repo <checkout>`. See [Catching Nuko up to upstream](../../docs/nuko/CATCHING-UP.md).

## Bot memory servers (`the memory host`)

Hindsight (`127.0.0.1:8889`), Honcho (`127.0.0.1:8001` + `nuko-honcho-deriver.service`), Graphiti (`127.0.0.1:8002` + `nuko-graphiti-falkordb.service`), and Postgres (`nuko-memory-postgres.service`, Unix socket) run as systemd user units under the host's service user. Keep `~/.nuko/memory/{hindsight.env,honcho.env,honcho/config.toml,graphiti.env,falkordb/falkordb.conf}` at mode `600`.

- Keep `the memory host` Nuko restarts outside **3:50–5:30 AM Eastern** (`NUKO_UPDATE_QUIET_TIME`).
- Honcho: set `DERIVER_FLUSH_ENABLED=true` (without it Honcho waits 512 tokens or 30m before learning) and `AUTH_USE_AUTH=true` + `AUTH_JWT_SECRET`.
- Hindsight (`hindsight.env`): enable `HINDSIGHT_API_TENANT_EXTENSION=hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension` + `HINDSIGHT_API_TENANT_API_KEY`, and cap reranker latency:
  ```sh
  HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW="20"
  HINDSIGHT_API_RERANKER_ONNX_THREADS="6"
  HINDSIGHT_API_RERANKER_ONNX_BATCH_SIZE="8"
  ```
- Graphiti: deploy `scripts/nuko/graphiti/{server.py,pyproject.toml,uv.lock}` into `~/.nuko/memory/graphiti` and run `uv sync --frozen --python /usr/bin/python3.12`. FalkorDB is SSPL/AGPL (self-use only; never expose as a service to others).
- Multi-machine access: publish ports `8889`, `8001`, `8002` over Tailscale with `tailscale serve --bg --https=<port> http://127.0.0.1:<port>` and configure remote hosts with `https://<memory-host>.<tailnet>.ts.net:<port>`, the matching API keys, and identical bank/workspace names.
- instabox worker boxes get no memory keys: they reach the shared bank (and Neon tokens) through `nuko-box-services` on `127.0.0.1:8890`; see [box-services/README.md](box-services/README.md).

## macOS signing & nightly publishers

Signed DMG (requires Developer ID Application identity and `asc` 7+):

```sh
PATH="$HOME/.local/share/vite-plus/bin:$PATH" NUKO_DESKTOP_SIGN_IDENTITY="$LOCAL_DEVELOPER_ID_IDENTITY" mise exec node@26.13.1 -- vp run dist:desktop:dmg
scripts/nuko/notarize-mac.sh release/Nuko-0.1.13-arm64.dmg
```

Packaged macOS Nuko uses the `Nuko Safe Storage` keychain entry (switching from older builds with a different keychain entry requires re-pairing).

- **Desktop publisher:** put `NUKO_DESKTOP_SIGN_IDENTITY`, `NUKO_DESKTOP_UPDATE_URL` (`https://<host>.<tailnet>.ts.net:9443/<arch>/`), and `NUKO_DESKTOP_UPDATE_DIRECTORY` in a mode-600 file outside the checkout, then run `scripts/nuko/install-desktop-publisher-mac.sh <repo> <config>`. On-demand run: `launchctl kickstart "gui/$(id -u)/com.nukonova.nuko.desktop-publisher"`.
- **iOS TestFlight publisher:** put `NUKO_IOS_APP_ID`, `NUKO_IOS_TESTFLIGHT_GROUP`, `NUKO_IOS_APP_STORE_PROFILE`, `NUKO_IOS_DISTRIBUTION_KEY`, `NUKO_IOS_DISTRIBUTION_CERTIFICATE` (and optional `NUKO_IOS_TIME_SENSITIVE=1`, `NUKO_IOS_BOT_AVATARS=1`, `NUKO_IOS_APP_STORE_EXTENSION_PROFILE`) in a mode-600 file outside the checkout, then run `scripts/nuko/install-ios-publisher-mac.sh <repo> <config>`. On-demand run: `launchctl kickstart "gui/$(id -u)/com.nukonova.nuko.ios-publisher"`. See [iPhone runbook](../../docs/nuko/iphone-and-push.md).

## Windows

For the first install, extract the official Windows Node ZIP matching `engines.node` into `%USERPROFILE%\.nuko\tools\node-v<version>-win-<arch>` (updates install later versions themselves), and install Vite+ privately:

```powershell
$env:VP_HOME = Join-Path $HOME '.nuko/tools/vite-plus'
$env:VP_SELF_SETUP_NO_MODIFY_PATH = '1'
$env:VP_NODE_MANAGER = 'no'
irm https://vite.plus/ps1 | iex
```

Then run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/nuko/install-service.ps1`. Task Scheduler starts `Nuko-Server-<SID>` and `Nuko-Update-<SID>` only after user sign-in. Publish over Tailscale with `tailscale serve --bg --https=4773 http://127.0.0.1:4773`. Keep upstream catch-up on Linux/macOS.

## Live model evals & acceptance

`vp run nuko:evals` and `vp run nuko:acceptance` run against the local subscription proxy (consuming live quota; keep combined concurrency <= ~12 in-flight samples). Use `vp run nuko:test-acceptance` for offline harness tests.

## Sharded test runs

`nightly.sh accept` and the nightly catch-up's `verify` run every heavy check on instabox boxes at once (`scripts/nuko/remote-verify.ts`); the host only runs the git checks and the upgrade of a copy of its database, launches, collects and publishes. One seed box starts from the snapshot `nuko-test-base-<toolchain>-<lockfile>`, takes the candidate as a git bundle of the commits it lacks (an unpushed merge works too), installs, and is saved as a snapshot that 22 boxes start from: 16 run `check:changed`'s test files together with the whole t3 test suite, 2 the Bot and Nuko tests, and one each `check:changed`'s other steps with `i18n:check` and the rebrand test, the upstream baseline, the regression suite, and the build with the upgrade of a database the base build made. This host's own database never leaves it: the candidate's migrations run on a copy here, which needs only `vp i`, not a build. On the checks box a `vp` shim hands the main test step to the 16 shards, so `check:changed` reports their result.

The regression suite (`node scripts/nuko/regression-suite.ts`, every `*.regression.test.ts`) runs on every path through this host's `regression-check.ts`, before the long checks. It fails when a test fails, when the merge dropped a regression test or the runner that Nuko main has, or when the runner's report does not cover every tracked regression test. The upstream-failure allowance never excuses a regression test, and `publish` refuses a verdict that did not run the suite.

- A file whose only failures ran out of time (a test or hook timeout, a Playwright action timeout, or a polled matcher or `vi.waitFor` that gave up) runs once more on its box; a second failure stands. For a browser test this is read from each error's own line and its `Caused by:` lines in the shard's console, never from the code frame under it. Any other failure stands at once, and so does a `vi.waitFor` that rethrew its callback's error. A shard that hit an error outside any test, or whose log could not be read, fails. A box that fails to start or is lost is replaced once by a new one. The boxes start from the snapshot with `--fail-fast`, on any host with room: `instabox fork` puts all of them on the seed's host, where they slowed each other until tests ran out of time (Dec 24 2026: a 1 s test file took 16 to 30 s, and three runs failed). Saving the snapshot takes about three minutes, and it is deleted when the run ends; a run deletes copies older than a day that a stopped run left. A run starts at most two seeds plus twice the boxes it needs. Nightly test runs use CI's umask 022, as `check:changed` does.
- The snapshot holds the repo, Node, Vite+, the installed dependencies and Chromium, and no credentials: boxes are created with `--no-vault --secrets none`, and a credential scan runs before this snapshot is saved. When the lockfile or a toolchain pin changes, the seed is saved as the new snapshot and older `nuko-test-base-*` snapshots are deleted. Without a snapshot for the toolchain, the seed is built from the template first, which adds about two minutes. The template is Debian, whose `/etc/profile` resets PATH in every login shell; the setup deletes that reset, which Ubuntu (upstream's CI) does not have, so a login shell keeps the caller's PATH as `DesktopCliCommand.test.ts` expects. The setup fails if a login shell still drops it.
- Each run's box logs, secrets masked, stay in `~/.nuko/test-shards/runs` (the last 5 runs).
- Every box has `--delete-after` as a backstop and is deleted when its work ends, on failure, and on SIGINT, SIGTERM or SIGHUP. A later run deletes boxes left by a run from this host that died.
- Without the `instabox` CLI, a sign-in or quota, or with a dirty checkout, the checks run on this host as before and the log says why; a host with `NUKO_BUILD_HOSTS` hands a clean checkout to GitHub instead (below). `NUKO_TEST_SHARDS_CLI` in `~/.nuko/service.env` names another instabox command, such as a wrapper signed in to a second account, and `NUKO_TEST_SHARDS_ORG` the instabox org.

## Checks on GitHub

A host with `NUKO_BUILD_HOSTS` never runs the heavy checks itself. When neither the Mac nor a box can take them, it hands the finished merge to GitHub (`scripts/nuko/github-verify.ts`, `.github/workflows/nuko-catch-up-test.yml`). GitHub only tests; this host alone publishes.

- **What is tested:** the exact commit, pushed to its own ref under `refs/nuko-catch-up/`. That is no branch or tag, so no other workflow starts. The ref is deleted when the result is read. When the 7:00 AM run can't read it, the ref stays for a run by hand that morning, and the next night's first run deletes it. One that a crash left is deleted by the next hand-over after a day.
- **The checks are the boxes' own,** with the same setup and scripts: `check:changed`, `i18n:check` and the rebrand test, the upstream baseline, the regression suite, the build with the database upgrade and rollback, the changed-file and t3 tests on 12 jobs, and the Bot and Nuko tests on 4. The scripts that judge come from `main`, not from the merge. Every job asks for a GitHub-hosted runner, because `NUKO_CI_RUNS_ON` can point at the boxes that are missing.
- **The night's run ends after the hand-over** and frees the maintenance lock. Each later timer run looks for the result. Waiting doesn't count as a try; a run that ended without a decision does. A run that no later timer run would read waits for the result instead: `nightly.sh accept`, a dry run, and an agent or a start by hand outside 1:00 to 5:00 AM.
- **Passed** counts only for the same commit and tree, from that workflow, with a result from every job. The acceptance record then says `"tested":{"on":"GitHub","run":"<link>"}`; it names the Mac or the boxes the same way.
- **Failed** goes to the agent. `prepare` shows it the failed tests as `failedOnGitHub`, because no log of them is on this host.
- **Undecided** is everything else: a job that was cut off, cancelled or gave no result, a check that was killed or a step of `check:changed` that ran out of time, a failed test when the upstream baseline is missing, or no result after 3 hours. It is never a pass and never a failure of the merge; a test that really failed stays a failure, even when another job was lost. The timer run that reads it starts over with the Mac, and after two undecided runs GitHub isn't asked again that night.
- **The timer hands nothing over after 5:00 AM,** and a run whose result the 7:00 AM run finds unfinished or can't read ends the night. When no place could decide, the night fails with a notice that gives the reason for each place.
- The host needs the `gh` CLI signed in with the scopes `repo` and `workflow`.

## Checks on a Mac

With `NUKO_MAC_HOST` set in `~/.nuko/service.env` (an SSH host name you choose), the catch-up's `verify` and `nightly.sh accept` run the heavy checks in an x86-64 Linux container on that Mac first, and on instabox boxes when the Mac cannot take them or a check fails there (`scripts/nuko/mac-verify.ts`). The host still runs the git checks, the upgrade of a copy of its own database (which never leaves it, and which instabox then does not repeat), and the publish.

- The Mac needs Docker Desktop, which runs the x86-64 container under Rosetta. On Dec 7 the Bot and Nuko tests took 883 s there against 143 s in an arm64 container; `NUKO_MAC_PLATFORM=linux/arm64` runs natively, but then a regression only x86-64 has (a missing x64 native binding, for example) passes on the Mac. The worker starts Docker Desktop when it is not running and stops it afterwards. Its VM needs room for the build and the tests: 32 GB of memory on the Mac (Settings, Resources). The worker runs the Docker CLI alone on its PATH, with a config that holds only Docker Desktop's plugin folder, because the CLI otherwise asks the keychain for registry credentials, which an SSH session cannot read.
- The container is laid out as an instabox box (Ubuntu 24.04, the user `nuko` with its home in `/data/home`, the checkout in `/data/home/nuko`). It has no host folders and no credentials. Before any check, root in the container blocks its traffic to this Mac, its LAN, link-local addresses and the tailnet, keeping the internet and Docker's DNS; the checks run as `nuko`, which has no capabilities to change that. An image per toolchain and lockfile holds Vite+, Node, the upstream clone, the installed dependencies and Chromium, as the instabox snapshot does. It installs the base commit's dependencies when the base has the candidate's lockfile, so a candidate's install hooks run only in its own container. The two newest images of each kind are kept.
- The host copies its own `mac-worker.ts`, `maintenance.ts`, `test-baseline.ts`, upstream failure list and `runtime.sh` to `~/.nuko/catch-up-runner/scripts-<hash>` on the Mac, and the worker copies the last four into the container under `/opt/nuko-host`, owned by root, so a candidate cannot change the scripts that judge it. The host also writes each step's script, from the same builders the instabox boxes use. The Mac keeps a bare clone in `~/.nuko/catch-up-runner/repo.git`; Nuko's private commits arrive as a git bundle of what it lacks.
- The steps run in the host's order, each timed: install, `i18n:check`, the rebrand test, the regression suite, the upstream baseline, `check:changed` with that allowance, the Bot and Nuko tests, the t3 tests, and the build with the database upgrade and rollback check. The worker reads each step's exit code itself, outside the container. The first failed step ends the run.
- A Mac pass counts only when every step passed. A failure on the Mac is logged and the run moves to instabox, whose result stands, because the boxes rerun a test file that only timed out and the container does not. Setup trouble on either side also moves the run to instabox; only a failed upgrade of this host's database copy fails it outright.
- The Mac is skipped when it is unreachable, has no Docker Desktop, had keyboard, mouse or trackpad input in the last `NUKO_MAC_MIN_IDLE_MINUTES` (15), when its 5-minute load is above `NUKO_MAC_MAX_LOAD` (0.5) per core, on battery, under memory pressure, below `NUKO_MAC_MIN_FREE_GB` (40), or while another catch-up run holds it. It is abandoned for instabox, and its run and containers stopped, when Docker, the image, the commits or the start fail, when the run dies, after 10 minutes without contact, or after 6 hours. A lock older than 7 hours is taken over, and a run removes containers a dead worker left.
- Each run's step results stay in `~/.nuko/test-shards/runs/<run>/mac-status.log` on the host, and each step's output in `~/.nuko/catch-up-runner/runs/<run>` on the Mac (the last 5 runs).
