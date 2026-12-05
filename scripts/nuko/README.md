# Nuko service

On Linux or macOS, run `scripts/nuko/install-service.sh` from a permanent Nuko checkout. Add `--catch-up` on the one host that publishes catch-ups. The server binds to loopback on port 4773. On Linux the user manager needs to remain running after sign-out. On macOS the jobs run in the logged-in user's launchd session.

The installer builds Nuko's `origin/main` and installs the user service and update timer. On the catch-up host, `--catch-up` also registers the checkout as a project, creates a 4 AM routine for the chief if absent, and installs the catch-up timer, which runs every 30 minutes from 1 AM to 7 AM local time and catches up once a night. Mark an active Bot as chief before setting up the routine. It uses that Bot's configured model. On an existing host, update the running server before rerunning the installer from a checkout that includes these scripts.

To set up just the routine on a running server, run `node scripts/nuko/install-routine.ts` from the checkout with the pinned Node version. Repeating the command finds the existing routine. To move it to another Bot, pause the old routine, copy its one-line instruction, then create a daily 04:00 routine on the other Bot's Routines panel with that instruction and the same checkout project. Delete the old routine once the new one is saved.

The update timer checks every 10 minutes but installs in batches, like T3 Code's nightly builds ([`release.yml`](../../.github/workflows/release.yml) checks every 30 minutes and [`check-nightly-release.cjs`](../../.github/scripts/check-nightly-release.cjs) cuts a nightly only when the last is 6 hours old). A new `main` commit installs only once `NUKO_RELEASE_INTERVAL_HOURS` (in `service.env`, 6 by default, 0 for every commit) have passed since the last install, or in the hour after a quiet time that came after it; runs in between log `batched: next release after <time> ET` and leave `last.json` as it was. A tap on Update installs at once. It skips while another maintenance job runs. Once the new build passes the database test, it restarts the server when nothing is running (no active or queued run, apart from a queue Stop held, and no open background command, monitor or subagent), or when the server continues every running thread after the restart. It does not wait for a tap on Update. A thread holds the restart if **Continue threads after restarts** is off for its project, it waits on an approval or secret, it is snoozed, or the server could not resume it: its turn ended and only an unawaited background command or monitor is still open, or its provider session cannot be resumed. Before restarting, the update pauses new routine and watcher runs and checks again 5 seconds later, so a run that started as the pause began is counted. If that check finds a thread that holds the restart, the pause ends, so heartbeats and watchers keep running while an update waits. The pause clears itself within 2 minutes if the update job dies, and a routine on a clock time waits at most 8 minutes, so it is never counted as missed. A tap on Update waits for a thread that holds the restart for up to 2 hours. If the update is still waiting at the quiet time (`NUKO_UPDATE_QUIET_TIME` in `service.env`, 04:00 host local time by default), it restarts anyway, so a fix lands within a day; the restarted server continues the runs it cut short where it can. A tap on Update for a newer commit replaces a waiting update: the waiting job logs that it gives way at its next check, then removes its build checkout, which can take a minute or more, before the newer job starts. A commit that fails to build or install is not retried until the next day or a newer commit. Update logs older than a week are deleted. On an existing host, rerun the installer from a checkout of the new `main` to replace the old morning schedule. It installs only commits that pass the accepted upstream history check. See [Catching Nuko up to upstream](../../docs/nuko/CATCHING-UP.md) for the three catch-up commands and how the fallback works.

The installer creates `~/.nuko/service.env` with mode 600 and preserves any existing file. The server and both jobs load it. Use one literal `KEY=value` per line. Empty lines and lines beginning with `#` are allowed.

- Set `PATH` to include the directories containing `claude` and `codex` along with your usual system paths. Use absolute paths.
- Set `NUKO_NODE` to override the Node executable. Nuko requires the exact version in the checkout's `engines.node` and looks on PATH, in mise, and in fnm's installed versions. For a custom fnm location, set `FNM_DIR`.
- Set `VITE_PLUS_BIN_DIR` if `vp` is outside `~/.local/share/vite-plus/bin`.
- Set `NUKO_HINDSIGHT_URL` for the memory endpoint, `NUKO_HINDSIGHT_SHARED_BANK` for shared memory, and `NUKO_HINDSIGHT_BANK_PREFIX` for default bot banks. `NUKO_HINDSIGHT_BOT_BANKS` accepts a JSON object for explicit bot bank assignments. Set `NUKO_HINDSIGHT_API_KEY` if the endpoint requires it.
- Set `NUKO_HONCHO_URL` for the Honcho server that models Julio, and `NUKO_HONCHO_API_KEY` if it requires a key. `NUKO_HONCHO_WORKSPACE` (default `nuko`) and `NUKO_HONCHO_USER_PEER` (default `julio`) name the workspace and Julio's peer; use letters, digits, `_` and `-`. Bots share the workspace, so every machine whose bots should know the same things about Julio uses the same values.
- Set `NUKO_GRAPHITI_URL` for Nuko's Graphiti service, which records what changed and when, and `NUKO_GRAPHITI_API_KEY` for its key. Bots' own graphs are named after their threads and the shared graph is `nuko-shared`, so every machine whose bots share memory uses the same service.
- On the Honcho server, set `DERIVER_FLUSH_ENABLED=true`. Without it Honcho waits for 512 tokens of new chat, or 30 minutes, before it learns from a message.
- The memory servers listen on loopback on the host that runs them. To use them from another machine, publish each one to the tailnet from that host with `tailscale serve --bg --https=<port> http://127.0.0.1:<port>`, require an API key on it, and put its `https://<host>.<tailnet>.ts.net:<port>` address and key in this machine's `service.env`.

For phone access, run the built CLI with Tailscale Serve enabled. Use the one-time pairing token or scan the QR code printed by `pair` on your phone.

```sh
node "$HOME/.nuko/current/apps/server/dist/bin.mjs" pair --base-dir "$HOME/.nuko" --tailscale
```

Use the same pinned Node as the service. The command publishes the loopback server to your tailnet over HTTPS. Pass `--tailscale-serve-port` if the default HTTPS port already serves another app.

Results are in `~/.nuko/catch-up/last.json` and `~/.nuko/update/last.json`. Use `t3_bot_nuko_status` from a Bot to read them. Each result includes its log path.

Run `nightly.sh --dry-run` to try the clean path in a disposable home without pushing, `nightly.sh accept --dry-run` to verify and rehearse accepting upstream commits already on `origin/main`, or `update.sh --dry-run` to test a build without switching links. Use `--sandbox /path/to/disposable-home --repo /path/to/checkout` for a complete rehearsal. Both remotes must be bare clones inside the sandbox. Combine `--dry-run` with `--sandbox` to run the catch-up phases separately without pushing. In sandbox mode an update can switch its test links without calling the host service manager.

## Bot memory servers (installed on hermes-home)

Nuko's Hindsight, Honcho and Graphiti run as separate systemd user services under the `hermes` account. The `nuko-memory-postgres.service` cluster stores both databases under `~/.nuko/memory/postgres` and accepts connections through a private Unix socket. The service units live in `~/.config/systemd/user`, and the settings are in `~/.nuko/memory/hindsight.env`, `~/.nuko/memory/honcho.env`, and `~/.nuko/memory/honcho/config.toml`. Keep all three configuration files at mode 600.

For the Hindsight cutover, set `NUKO_HINDSIGHT_URL=http://127.0.0.1:8889` in `~/.nuko/service.env` and restart `nuko.service` when no thread is running. On this host, keep Nuko restarts outside 3:50–5:30 a.m. Eastern, so set `NUKO_UPDATE_QUIET_TIME` outside that window. The Honcho API is separately available at `http://127.0.0.1:8001`, with background processing in `nuko-honcho-deriver.service`. Setting the Hindsight URL connects Nuko's bot memory tools to Hindsight. Nuko's code does not read or write Honcho until its settings are added.

Hindsight reranks a recall's candidates with a local cross-encoder, and that step sets how long a recall takes: with Hindsight's defaults (up to 300 candidates and 2 ONNX threads on hermes-home) a bank of a few hundred memories took 3 to 4 seconds, longer than a turn waits. Set these in `hindsight.env`, since Nuko's recalls use the `low` budget:

```sh
HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW="60"
HINDSIGHT_API_RERANKER_ONNX_THREADS="6"   # about half the host's cores
HINDSIGHT_API_RERANKER_ONNX_BATCH_SIZE="8"
```

A smaller batch pads each short memory less: on hermes-home, 60 candidates scored about a fifth faster than with the default of 32. The reranker's time also grows with the query, so a turn searches with the start of the incoming message's own words, leaving out links, ids and a wake's fixed opening line.

hermes-home also sets `HINDSIGHT_API_RERANKER_LOCAL_BUCKET_BATCHING="true"`. It changes nothing with the `onnx` reranker, which always sorts candidates by length; only the `local` provider reads it.

Graphiti runs as `nuko-graphiti.service` on `http://127.0.0.1:8002`, a small service in [`graphiti/`](graphiti/) built on `graphiti-core`. Graphiti's own REST server is a reference implementation without authentication that queues episodes in memory; Nuko's service refuses to start without `GRAPHITI_API_KEY`, checks it on every request, adds each episode before it answers, skips an id it already holds, and runs at most `GRAPHITI_MAX_EXTRACTIONS` (default 2) extractions at once. Its graph database is FalkorDB in `nuko-graphiti-falkordb.service`, which runs the Redis server and FalkorDB module from FalkorDB's `falkordblite` package on a private Unix socket with its data in `~/.nuko/memory/falkordb`. Each graph is a separate FalkorDB graph. Settings are in `~/.nuko/memory/graphiti.env` and `~/.nuko/memory/falkordb/falkordb.conf`, both mode 600. To install or update it, copy `server.py`, `pyproject.toml` and `uv.lock` into `~/.nuko/memory/graphiti` and run `uv sync --frozen --python /usr/bin/python3.12` there. A Bot can forget a Graphiti fact only once the service returns fact ids and has `/v1/facts/end`. FalkorDB is licensed under SSPL or AGPL; running it for Nuko's own use is fine, but do not offer it as a service to others.

Every engine checks a key on each request, and every machine's Nuko uses the same memory. Hindsight uses its built-in check: `HINDSIGHT_API_TENANT_EXTENSION=hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension` and `HINDSIGHT_API_TENANT_API_KEY` in `hindsight.env`. Honcho uses its own: `AUTH_USE_AUTH=true` and `AUTH_JWT_SECRET` in `honcho.env`, with an admin token made by Honcho's `scripts/generate_jwt.py --admin`. The services listen on loopback; `tailscale serve --https=<port>` publishes ports 8889, 8001 and 8002 to the tailnet over HTTPS. Nuko on the memory host keeps the loopback addresses. Every other machine sets `NUKO_HINDSIGHT_URL`, `NUKO_HONCHO_URL` and `NUKO_GRAPHITI_URL` to `https://<memory host's tailnet name>:<port>`, the three `NUKO_*_API_KEY` values, and the same `NUKO_HINDSIGHT_SHARED_BANK`, `NUKO_HINDSIGHT_BANK_PREFIX` and `NUKO_HINDSIGHT_BOT_BANKS` as the memory host. A machine without these settings runs its bots without memory.

All three engines use the Codex provider's subscription proxy for generation and the host's loopback embedding endpoint for vectors. Nuko's banks, Honcho workspaces, graphs, and databases are separate from Hermes agent memory.

## Signed macOS disk image

Run from the checkout on a Mac with Xcode command-line tools, the Developer ID Application identity in the local keychain, and `asc` 7 or later configured for the same team. Use the Node version pinned in `package.json`.

```sh
PATH="$HOME/.local/share/vite-plus/bin:$PATH" NUKO_DESKTOP_SIGN_IDENTITY="$LOCAL_DEVELOPER_ID_IDENTITY" mise exec node@26.13.1 -- vp run dist:desktop:dmg
scripts/nuko/notarize-mac.sh release/Nuko-0.1.13-arm64.dmg
```

Use the `.dmg` filename printed by your build. Omit `NUKO_DESKTOP_SIGN_IDENTITY` for the default ad hoc build.

The notarization command waits up to 30 minutes per submission. It staples the app inside the image, then signs, submits, and staples the finished image. It verifies both and writes the distributable DMG to `release/notarized/` beside the original build artifacts.

Packaged Nuko on macOS uses the `Nuko Safe Storage` keychain entry. If an older build encrypted saved pairings with a different entry, pair those environments again after upgrading.

## Nightly macOS desktop updates

Run the publisher on one signed-in Mac with Tailscale running. The Mac serves the feed over [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve), so it can publish a large update without uploading it to another machine. Other tailnet Macs can download while the publisher is online.

Put these settings in a private shell file outside the checkout and restrict it to your account with `chmod 600`. Use the publisher's Tailscale DNS name and set the URL suffix to `arm64` or `x64`, depending on the architecture.

```sh
NUKO_DESKTOP_SIGN_IDENTITY='your local Developer ID Application identity'
NUKO_DESKTOP_UPDATE_URL='https://your-host.your-tailnet.ts.net:9443/arm64/'
NUKO_DESKTOP_UPDATE_DIRECTORY="$HOME/Library/Application Support/Nuko Desktop Publisher/feed"
```

Install the publisher and feed login agents with `scripts/nuko/install-desktop-publisher-mac.sh /path/to/nuko /path/to/config`. The feed listens on loopback and Tailscale serves it over HTTPS on port 9443. The publisher checks `origin/main` every 30 minutes and publishes a new commit only once `NUKO_RELEASE_INTERVAL_HOURS` from its configuration (6 by default) have passed since its last publish, timed from the feed's `latest-mac.yml`. To publish sooner, run `NUKO_RELEASE_INTERVAL_HOURS=0 "$HOME/Library/Application Support/Nuko Desktop Publisher/publish.sh" /path/to/nuko /path/to/config`, with the setting left out of the configuration. Use `launchctl kickstart "gui/$(id -u)/com.nukonova.nuko.desktop-publisher"` to run it on demand. The publisher writes status to `~/Library/Application Support/Nuko Desktop Publisher/publisher.log` and redacted diagnostics to the `runs` folder beside it.

The publisher fetches `origin/main` and builds in a disposable checkout. It checks the same upstream acceptance record as the server updater before building. It keeps the version increasing even if the feed is lost, makes the manifest visible after the stapled ZIP is in place, and retains the two newest ZIPs. Stable and Nightly read the same private release stream. A run for the same published commit skips the build.

An existing copy without an update feed needs a one-time bootstrap. Install the notarized app from the publisher’s ZIP, or install a signed, notarized disk image built with `NUKO_DESKTOP_UPDATE_URL` set. Once bootstrapped, Nuko checks the feed every 30 minutes, downloads a new version, and restarts to install it once you have been idle for 30 seconds. The app's local server restarts with it, and its interrupted threads continue when **Continue threads after restarts** is on. If an install did not apply, the app does not retry that version on its own.

## Nightly iPhone builds through TestFlight

The iOS publisher builds `origin/main` on the same Mac and uploads it to TestFlight, so the iPhone updates over the internet. It needs Xcode, CocoaPods, `asc` signed in to the Apple team, and the files the [iPhone guide](../../docs/nuko/iphone-and-push.md#updates-through-testflight) describes: the App Store Connect app record, an internal tester group, an App Store provisioning profile, and the Apple Distribution private key and certificate.

Put these settings in a private file outside the checkout with mode 600. Keep the key, certificate and profile outside the checkout too.

```sh
NUKO_IOS_APP_ID='App Store Connect app ID'
NUKO_IOS_TESTFLIGHT_GROUP='internal TestFlight group ID'
NUKO_IOS_APP_STORE_PROFILE="$HOME/.nuko/keys/Nuko_App_Store.mobileprovision"
NUKO_IOS_DISTRIBUTION_KEY="$HOME/.nuko/keys/nuko-ios-dist.key"
NUKO_IOS_DISTRIBUTION_CERTIFICATE="$HOME/.nuko/keys/nuko-ios-dist.cer"
# After the App ID has Time Sensitive Notifications and the profile is regenerated:
NUKO_IOS_TIME_SENSITIVE=1
# After the App ID has Communication Notifications, the extension has its own App ID and both
# profiles are regenerated (docs/nuko/iphone-and-push.md#bot-avatars-in-alerts):
NUKO_IOS_BOT_AVATARS=1
NUKO_IOS_APP_STORE_EXTENSION_PROFILE="$HOME/.nuko/keys/Nuko_Notifications_App_Store.mobileprovision"
```

Install the login agent with `scripts/nuko/install-ios-publisher-mac.sh /path/to/nuko /path/to/config`. It checks `origin/main` every 30 minutes and uploads a new commit at most once every 3 hours, so testers are not flooded. Runs in between finish an upload Apple is still processing. Use `launchctl kickstart "gui/$(id -u)/com.nukonova.nuko.ios-publisher"` to run it on demand. Status goes to `~/Library/Application Support/Nuko iOS Publisher/publisher.log` and redacted diagnostics to the `runs` folder beside it.

A run does nothing when `origin/main` is at the commit it last uploaded, unless that upload is 60 days old; TestFlight builds expire after 90. Otherwise it checks the upstream acceptance record, builds in a disposable checkout with the next free build number, uploads with the commit in the What to Test note, waits for Apple to finish processing and checks that the build reached the group. The group must have access to all builds; Apple then adds each build to it and refuses adding one by hand. Before uploading it notes the commit and build number. If a run stops after Apple has the file, the next run finishes that build instead of uploading the same commit again; if Apple never received it, the next run builds again. `build-ios.sh` lets one App Store build sign at a time and removes its temporary keychain and profile when stopped.

## Windows

Use a permanent checkout and run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/nuko/install-service.ps1` as the user who will run Nuko. First extract the official Windows Node ZIP for the checkout's exact `engines.node` and architecture into `%USERPROFILE%\.nuko\tools`, keeping its `node-v<version>-win-<arch>` folder. Install a new pinned Node version there before an update that requires it.

Install Vite+ into the private tool directory from a PowerShell session. These settings let Nuko build with Vite+ without changing your shell or system PATH.

```powershell
$env:VP_HOME = Join-Path $HOME '.nuko/tools/vite-plus'
$env:VP_SELF_SETUP_NO_MODIFY_PATH = '1'
$env:VP_NODE_MANAGER = 'no'
irm https://vite.plus/ps1 | iex
```

After a reboot, Nuko stays down until you sign in. Task Scheduler starts `Nuko-Server-<SID>` at sign-in and starts it again within a minute if it exits. `Nuko-Update-<SID>` runs the update schedule while the user is signed in. Running that task on demand follows the same release gap as the schedule; tap Update in the app for an immediate update, and read `%USERPROFILE%\.nuko\update\last.json` for its outcome. Server startup errors and stderr are kept in `%USERPROFILE%\.nuko\server-stderr.log`. Windows stores the current and previous build paths in JSON files of the same names under `.nuko`. Keep upstream catch-up on a Linux or macOS host.

To publish Nuko on a separate HTTPS port in your tailnet, run:

```powershell
tailscale serve --bg --https=4773 http://127.0.0.1:4773
```

## Testing Bots with a real model

Both commands run on this machine's subscription proxy, not a paid API key, and spend its usage limits. Run them from the checkout with the pinned Node.

### Behavior cases: `vp run nuko:evals`

Runs every case in `evals/mcp-tool-use/cases/nuko.ndjson` at 2 samples and prints a pass table per model. Results go to `evals/runs/` (ignored by git).

- Without `--model`, it picks the first Codex model the harness runs that the proxy serves now and the Codex provider does not hide in Nuko's settings (GPT-6 Luna on the Mac). The shell is played by the harness's recommended proxy model (GPT-6.1 Terra).
- `--model claude-opus-5-5` runs a Claude model through the `claudeAgent` provider instance's `ANTHROPIC_BASE_URL` (the `claude_px` relay), read from `~/.nuko/userdata/settings.json` (never the official app's). `--claude-instance` and `--anthropic-base-url` override it; the URL must be a relay on this machine, and no paid key from your shell or the root `.env` is sent there.
- With more than one `--model`, each writes to `<--out>/<model>`. Results are written as each case finishes, and a case regex JavaScript rejects stops the run before any model call.
- `--failed-in <results.jsonl>` reruns only the cases that failed there. Use it after a change instead of a second full pass. `--case`, `--samples`, `--concurrency` and `--dry-run` pass through.
- Known failure: `nuko-worker-bot-turn-approved` fails on Claude models because of the eval clock, not the worker rule. The case's attested message carries one fixed date, but the two templates' "today" differ (the Claude capture says 2026-10-24, the Codex one 2026-10-14). With the date set to the Codex day, a Claude worker sees an approval 10 days old from another thread and refuses it. Fixing it needs the harness to put each template's date into the envelope.
- Measured on 2026-11-29: one full pass is 98 samples. Luna at 8 in flight took about 60 minutes; Opus 5.5 at 4 in flight took about 40. Keep both runs together under about 12 samples in flight.

### Live acceptance: `vp run nuko:acceptance`

Starts two disposable Nuko servers on free ports, links them with full access, creates a test chief Bot on the first, and runs the scenarios in `scripts/nuko/acceptance/scenarios.ts` with a real model taking the Bot's and the workers' turns. Each scenario sends the Bot a message as Julio would, through the same command the app sends, and follows the ids it creates: the Bot's run, the worker thread and its runs, the wake for that worker and the run the wake started. It asserts on what the servers recorded, not on wording: threads and where they ran, watches, wakes, what reached Julio, the envelope a worker's model received, file contents in the fixture, open work items, and pushes and memory calls handed to local stand-ins.

- The agents are real and run as you, with your home folder. Each server's workers work in a fixture project under the run's folder. After every scenario, once nothing is running, the runner resolves every recorded command path and file change against its thread's folder and through symlinks, and fails the scenario if a file change lands outside the run's folder or a command names a path outside it (reads of system folders such as `/usr` are allowed). The check reads the recorded turn items, so it cannot see a path a command builds at run time.
- By default the Bot is told nothing about access, so it starts workers in its usual mode and answers its linked workers' approvals itself. `--full-access-workers` adds "Launch workers on other machines with full access" to the test Bot's instructions: workers then run commands without approval, with your access.
- Data lives in a new owner-only folder `~/.nuko/acceptance/<time>-<random>/{home,remote}`. A passing run deletes it, only if no part of its path is a symlink and it is still the folder the run created. A failing run keeps the evidence (each failure names its file) and deletes the copied settings and the throwaway push key.
- The provider is the first enabled `claudeAgent` instance with an `ANTHROPIC_BASE_URL` in `~/.nuko/userdata/settings.json` (`--instance` to pick another); the official app's settings are never read. The URL must use a literal loopback address (`127.0.0.1` or `[::1]`) with no user name or password. Each server gets only the relay route's fields (base URL, Haiku model and three Claude Code switches), a placeholder key and its own empty Claude Code home, so no keychain login is read and no key or token is copied. The model is the first live, visible one in that instance's model order (`--model` to override).
- Apple and the memory servers are never contacted. A preload in the disposable servers sends APNs connections to a local HTTP/2 stand-in, a stand-in phone pairs the way the app does to register for push, and `NUKO_HINDSIGHT_URL` points at a local stand-in. From your shell, the servers and their agents get only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TERM`, `TZ`, `LANG` and `LC_*`; tokens and keys you export do not reach them.
- Limits: each scenario has a time limit and a turn limit, enforced by a wall-clock watchdog; when it ends or times out, its remaining steps stop, and the runner keeps stopping active runs on both servers until two checks in a row find none (if they will not stop, the run ends). The run stops starting scenarios after `--budget-minutes` (default 120) or `--max-turns` (default 60) provider runs. `--max-model-calls` (default 400) stops both servers at once when reached; it is approximate, counted every 5 seconds and at the end of each Bot turn, so requests already in flight finish, and the printed table says by how much it overshot.
- A supervisor process starts every server and CLI call, keeps their process groups in memory only, and stops them all when the runner asks, exits, crashes or is killed, and on its own clock 10 minutes past the time budget even if the runner is suspended. It also deletes the copied settings and push key on every stop. Ctrl-C, `SIGTERM` and `SIGHUP` go through the same shutdown. `vp run nuko:test-acceptance` (`scripts/nuko/acceptance/proof.ts`) checks these paths, the folder delete, the path check, the relay check and the environment allowlist with stand-in processes and temporary folders, with no model.
- `--scenario <id>` runs only the named ones; a scenario that builds on another lists it in `needs`. `open-work-reminder` is left out of the default run because it needs `--open-work-time-scale 60`, which shortens every open-work timer on both servers: `vp run nuko:acceptance --scenario open-work-reminder --open-work-time-scale 60`.
- To add a scenario, append an entry to `scenarios` in `scenarios.ts`.
- Measured on 2026-11-29 with Opus 5.5: the nine default scenarios used 28 provider runs and 146 model calls (about 43,000 output tokens, 11.5 million cache-read and 360,000 cache-write tokens) and took about 20 minutes. `open-work-reminder` alone used 4 runs and 32 model calls (8,500 output, 1.4 million cache-read tokens) in under 2 minutes.
