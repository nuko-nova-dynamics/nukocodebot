# Nuko service

On Linux or macOS, run `scripts/nuko/install-service.sh` from a permanent Nuko checkout. Add `--catch-up` on the one host that publishes catch-ups. The server binds to loopback on port 4773. On Linux the user manager needs to remain running after sign-out. On macOS the jobs run in the logged-in user's launchd session.

The installer builds Nuko's `origin/main` and installs the user service and update timer. On the catch-up host, `--catch-up` also registers the checkout as a project, creates a 4 AM routine for the chief if absent, and installs the 6:30 AM local fallback timer. Mark an active Bot as chief before setting up the routine. It uses that Bot's configured model. On an existing host, update the running server before rerunning the installer from a checkout that includes these scripts.

To set up just the routine on a running server, run `node scripts/nuko/install-routine.ts` from the checkout with the pinned Node version. Repeating the command finds the existing routine. To move it to another Bot, pause the old routine, copy its one-line instruction, then create a daily 04:00 routine on the other Bot's Routines panel with that instruction and the same checkout project. Delete the old routine once the new one is saved.

The update timer tries at 5:15 and 5:45, 6:15 and 6:45, 7:15 and 7:45, and again at 8:00 AM. It waits for a maintenance command that is running and skips when a thread is active or queued. It installs only commits that pass the accepted upstream history check. See [Catching Nuko up to upstream](../../docs/nuko/CATCHING-UP.md) for the three catch-up commands and how the fallback works.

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

Run `nightly.sh --dry-run` to try the clean path in a disposable home without pushing, or `update.sh --dry-run` to test a build without switching links. Use `--sandbox /path/to/disposable-home --repo /path/to/checkout` for a complete rehearsal. Both remotes must be bare clones inside the sandbox. Combine `--dry-run` with `--sandbox` to run the catch-up phases separately without pushing. In sandbox mode an update can switch its test links without calling the host service manager.

## Bot memory servers (installed on hermes-home)

Nuko's Hindsight, Honcho and Graphiti run as separate systemd user services under the `hermes` account. The `nuko-memory-postgres.service` cluster stores both databases under `~/.nuko/memory/postgres` and accepts connections through a private Unix socket. The service units live in `~/.config/systemd/user`, and the settings are in `~/.nuko/memory/hindsight.env`, `~/.nuko/memory/honcho.env`, and `~/.nuko/memory/honcho/config.toml`. Keep all three configuration files at mode 600.

For the Hindsight cutover, set `NUKO_HINDSIGHT_URL=http://127.0.0.1:8889` in `~/.nuko/service.env` and restart `nuko.service` when no thread is running. On this host, keep Nuko restarts outside 3:50–5:30 a.m. Eastern. The Honcho API is separately available at `http://127.0.0.1:8001`, with background processing in `nuko-honcho-deriver.service`. Setting the Hindsight URL connects Nuko's bot memory tools to Hindsight. Nuko's code does not read or write Honcho until its settings are added.

Graphiti runs as `nuko-graphiti.service` on `http://127.0.0.1:8002`, a small service in [`graphiti/`](graphiti/) built on `graphiti-core`. Graphiti's own REST server is a reference implementation without authentication that queues episodes in memory; Nuko's service refuses to start without `GRAPHITI_API_KEY`, checks it on every request, adds each episode before it answers, skips an id it already holds, and runs at most `GRAPHITI_MAX_EXTRACTIONS` (default 2) extractions at once. Its graph database is FalkorDB in `nuko-graphiti-falkordb.service`, which runs the Redis server and FalkorDB module from FalkorDB's `falkordblite` package on a private Unix socket with its data in `~/.nuko/memory/falkordb`. Each graph is a separate FalkorDB graph. Settings are in `~/.nuko/memory/graphiti.env` and `~/.nuko/memory/falkordb/falkordb.conf`, both mode 600. To install or update it, copy `server.py`, `pyproject.toml` and `uv.lock` into `~/.nuko/memory/graphiti` and run `uv sync --frozen --python /usr/bin/python3.12` there. FalkorDB is licensed under SSPL or AGPL; running it for Nuko's own use is fine, but do not offer it as a service to others.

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

Install the publisher and feed login agents with `scripts/nuko/install-desktop-publisher-mac.sh /path/to/nuko /path/to/config`. The feed listens on loopback and Tailscale serves it over HTTPS on port 9443. The publisher runs at 8:30 a.m. local time. Use `launchctl kickstart "gui/$(id -u)/com.nukonova.nuko.desktop-publisher"` to run it on demand. The publisher writes status to `~/Library/Application Support/Nuko Desktop Publisher/publisher.log` and redacted diagnostics to the `runs` folder beside it.

The publisher fetches `origin/main` and builds in a disposable checkout. It checks the same upstream acceptance record as the server updater before building. It keeps the version increasing even if the feed is lost, makes the manifest visible after the stapled ZIP is in place, and retains the two newest ZIPs. Stable and Nightly read the same private release stream. A run for the same published commit skips the build.

An existing copy without an update feed needs a one-time bootstrap. Install the notarized app from the publisher’s ZIP, or install a signed, notarized disk image built with `NUKO_DESKTOP_UPDATE_URL` set. Once bootstrapped, Nuko downloads new versions from the feed and offers to restart.

## Nightly iPhone builds through TestFlight

The iOS publisher builds `origin/main` on the same Mac and uploads it to TestFlight, so the iPhone updates over the internet. It needs Xcode, CocoaPods, `asc` signed in to the Apple team, and the files the [iPhone guide](../../docs/nuko/iphone-and-push.md#updates-through-testflight) describes: the App Store Connect app record, an internal tester group, an App Store provisioning profile, and the Apple Distribution private key and certificate.

Put these settings in a private file outside the checkout with mode 600. Keep the key, certificate and profile outside the checkout too.

```sh
NUKO_IOS_APP_ID='App Store Connect app ID'
NUKO_IOS_TESTFLIGHT_GROUP='internal TestFlight group ID'
NUKO_IOS_APP_STORE_PROFILE="$HOME/.nuko/keys/Nuko_App_Store.mobileprovision"
NUKO_IOS_DISTRIBUTION_KEY="$HOME/.nuko/keys/nuko-ios-dist.key"
NUKO_IOS_DISTRIBUTION_CERTIFICATE="$HOME/.nuko/keys/nuko-ios-dist.cer"
```

Install the login agent with `scripts/nuko/install-ios-publisher-mac.sh /path/to/nuko /path/to/config`. It runs at 9:30 a.m. local time, an hour after the desktop publisher. Use `launchctl kickstart "gui/$(id -u)/com.nukonova.nuko.ios-publisher"` to run it on demand. Status goes to `~/Library/Application Support/Nuko iOS Publisher/publisher.log` and redacted diagnostics to the `runs` folder beside it.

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

After a reboot, Nuko stays down until you sign in. Task Scheduler starts `Nuko-Server-<SID>` at sign-in and starts it again within a minute if it exits. `Nuko-Update-<SID>` runs the update schedule while the user is signed in. Run that task on demand for an immediate update and read `%USERPROFILE%\.nuko\update\last.json` for its outcome. Server startup errors and stderr are kept in `%USERPROFILE%\.nuko\server-stderr.log`. Windows stores the current and previous build paths in JSON files of the same names under `.nuko`. Keep upstream catch-up on a Linux or macOS host.

To publish Nuko on a separate HTTPS port in your tailnet, run:

```powershell
tailscale serve --bg --https=4773 http://127.0.0.1:4773
```
