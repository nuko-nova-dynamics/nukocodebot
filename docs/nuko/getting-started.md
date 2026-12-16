# Getting started with Nuko

Nuko is T3 Code plus Bots: always-on agents you talk to in one chat each. This page is for a member of the Nuko org who wants to run it on their own machine, with themselves as the owner. You need a machine, read access to the repo, and a signed-in coding agent. Everything else is optional.

## 1. Clone and install

You need:

- Git. For Nuko's pull request features, sign in to GitHub too (for example `gh auth login`).
- Node `26.14.0`, the `engines.node` in `package.json`. Install it with your Node manager, such as fnm or mise.
- [Vite+](https://viteplus.dev) (`vp`).

```sh
git clone https://github.com/nuko-nova-dynamics/nukocodebot.git nuko
cd nuko
vp i
```

Sign in to at least one coding agent CLI on this machine (`claude` or `codex`). Nuko drives the agents you are already signed in to; it does not need its own model keys. To try it with no account at all, OpenCode's free models (such as Big Pickle) work without a sign-in: turn OpenCode on in the welcome screen.

## 2. Run it

**To try it**, run the dev server from the checkout:

```sh
vp run dev
```

From a plain clone it keeps its data in `~/.nuko/dev` (inside a git worktree, in that worktree's `.nuko`). To pick the folder, pass it straight to the dev runner, with no `--`: `vp run dev --home-dir <folder> --no-seed`. If Rust is installed, the first start also compiles a small resource monitor with `cargo`; without Rust it starts anyway. It prints a pairing URL; open it in a browser. A fresh install opens a "Set up your agents" screen first: turn on the agents you signed in to (or OpenCode). Settings in the tables below come from the environment, so export them in the shell before `vp run dev`.

**To run it as a service** that survives restarts, from a checkout you keep:

- Linux and macOS: `scripts/nuko/install-service.sh`. If `vp` is not in `~/.local/share/vite-plus/bin`, set `VITE_PLUS_BIN_DIR` first. On Linux, enable lingering (`loginctl enable-linger "$USER"`) so it runs without a login session.
- Windows: follow "Windows" in [Nuko host operations](../../scripts/nuko/README.md) (`scripts/nuko/install-service.ps1`).

The service reads `~/.nuko/service.env` (mode `600`, one literal `KEY=value` per line; see [`scripts/nuko/service.env.example`](../../scripts/nuko/service.env.example)), binds `127.0.0.1:4773`, and keeps its data in `~/.nuko`. After editing `service.env`, restart the service. It prints no pairing URL; make one with the service's Node:

```sh
node "$HOME/.nuko/current/apps/server/dist/bin.mjs" pair --base-dir "$HOME/.nuko"
```

## 3. Set your owner name

Open **Settings → Threads → Bots** and set **Your name** and **Your pronouns**. Your Bots use them in their instructions, tool descriptions, approval questions, cards and notifications. With no name set, they say "the user". The setting is per machine: set it on every machine you run Nuko on (in **All environments**, one edit sets it on each linked machine).

A fresh install starts with no name.

## 4. Create a Bot

Click **New Bot** in the Bots rail, pick a model from a provider you are signed in to (the dev server preselects the scripted "Replay (dev)" model, so change it), and click **Create Bot**. The Bot asks what it should look after; answer in its chat. Approvals it raises for you show in that chat and in the needs-you list.

## 5. Optional services

Each of these is off until you configure it. Nuko and its Bots run without any of them, and none of them contacts another member's machines. **Settings → Threads → Optional services** shows which of shared memory, 1Password, instabox and a model proxy this machine has set up, with a link to each section below.

### Shared Bot memory

Without it, Bots can't remember anything across chats. `t3_bot_memory_read` says memory is off on this machine, the recall and remember tools are not offered, and Bots keep lasting facts in their own notes. Each Bot tells you so in its first chat with you, and after that a Bot mentions it at most once a week per machine.

The quickest setup is Hindsight on this machine. You need Docker and an LLM API key for Hindsight's fact extraction (OpenAI by default; Hindsight's [models page](https://hindsight.ai/oss/developer/models) lists others). This is the command from Hindsight's [installation guide](https://hindsight.ai/oss/developer/installation#docker), detached and bound to this machine only:

```sh
docker run -d --pull always --name hindsight --restart unless-stopped --shm-size=1g --stop-timeout 75 \
  -p 127.0.0.1:8888:8888 -p 127.0.0.1:9999:9999 \
  -e HINDSIGHT_API_LLM_API_KEY="$OPENAI_API_KEY" \
  -e HINDSIGHT_API_WORKER_ID=hindsight-nuko \
  -v hindsight-data:/home/hindsight/.pg0 \
  images.hindsight.ai/hindsight:latest
```

Then add these lines to `~/.nuko/service.env` and restart the service. For `vp run dev`, export them and pass `--memory` (or set `T3CODE_DEV_MEMORY=1`), and use a stand-in or separate workspace or bank so dev chats never touch live memory:

```sh
NUKO_HINDSIGHT_URL=http://127.0.0.1:8888
NUKO_HINDSIGHT_SHARED_BANK=nuko-shared
NUKO_HINDSIGHT_BANK_PREFIX=nuko-bot-
```

Hindsight creates each bank the first time a Bot writes to it. Its full image needs 1.5 to 2 GB of memory, and its web UI is at `http://127.0.0.1:9999`.

To run the engines elsewhere, run the ones you want on hosts you control (each is optional and independent) and set their addresses and keys:

- Hindsight: `NUKO_HINDSIGHT_URL`, `NUKO_HINDSIGHT_API_KEY`, plus banks: `NUKO_HINDSIGHT_SHARED_BANK` for memory every Bot shares, and `NUKO_HINDSIGHT_BANK_PREFIX` (each Bot gets its own bank under that prefix) or an explicit `NUKO_HINDSIGHT_BOT_BANKS` map. Without banks, remember and share fail with "no memory bank assigned" and never reach Honcho or Graphiti.
- Honcho: `NUKO_HONCHO_URL`, `NUKO_HONCHO_API_KEY`, and optionally `NUKO_HONCHO_WORKSPACE`. Your messages are stored under the peer `NUKO_HONCHO_USER_PEER`. Left unset, the peer is your owner name in lowercase, with spaces as hyphens and other unsupported characters removed (`owner` when nothing is left).
- Graphiti: `NUKO_GRAPHITI_URL`, `NUKO_GRAPHITI_API_KEY`.

"Bot memory servers" in [host operations](../../scripts/nuko/README.md) shows one working setup; its host names, users and restart windows are the owner's, so substitute your own.

### Model proxy (CLIProxyAPI)

Without it, agents use their own sign-ins directly. To route requests through a proxy, point a provider instance at it in **Settings → Providers**. Adding the proxy under the usage sources there is optional and only reports quota.

### 1Password

Without it, Bots can't read or save secrets by name and say so. To turn it on, put the `op` CLI on the service's `PATH` and set `OP_SERVICE_ACCOUNT_TOKEN` to a service account that can read the vault (and write to it, if Bots should save secrets). The vault is `NUKO_SECRETS_VAULT`, default `Agent Secrets`.

### instabox worker boxes

Without it, box tools say "instabox is not set up on this machine" and nothing polls instabox. Worker boxes need the `instabox` CLI signed in and a `nuko-worker` snapshot in your instabox org, or set `NUKO_BOX_SNAPSHOT` to another snapshot name. The snapshot must have the Node version in its checkout's `package.json` `engines.node` installed through fnm, mise, vite-plus, nvm or asdf, or on `PATH`; box commands resolve it from that pin rather than a fixed version path. There is no recipe in this repo for building a worker snapshot: the snapshot must hold a checkout at `~/.nuko/current` with its dependencies installed and a built `apps/server/dist/bin.mjs`. Do not include `~/.nuko/worker-boot.json` in the snapshot: the fleet removes it before capturing the snapshot, and the box writes it itself at boot. On the box, nginx listens on port 4774 and forwards it to the Nuko service on port 4773. The test snapshots built by `scripts/nuko/shard-tests.ts` do not set that up, so treat worker boxes as not available for now. Workers on your own machine work without them.

### Machine names in memory scope

Nuko knows this machine's host name and label and your linked machines' labels. Add other names to `NUKO_KNOWN_MACHINES` (comma-separated), or to `nukoKnownMachines` in the server settings file.

### Phone access

Without it, use the web client on this machine. To pair a phone over Tailscale, this machine needs a running Tailscale client with MagicDNS and HTTPS certificates enabled for your tailnet (on Linux, `tailscale serve` may also need operator permission). Then run:

```sh
node "$HOME/.nuko/current/apps/server/dist/bin.mjs" pair --base-dir "$HOME/.nuko" --tailscale
```

Open the link it prints, or scan its QR code, on the phone.

### iPhone push notifications

Without them, there are no push notifications. To turn them on, pair a push-enabled build of the iOS app and set `NUKO_APNS_KEY_PATH`, `NUKO_APNS_KEY_ID`, `NUKO_APNS_TEAM_ID`, `NUKO_APNS_BUNDLE_ID` and `NUKO_APNS_ENVIRONMENT` to an APNs key, bundle ID, team and environment that match that build (TestFlight builds use `production`). [iPhone and push](iphone-and-push.md) describes the owner's build.

## What works with nothing configured

The server, the web client, threads, worktrees, pull requests (with a GitHub sign-in, see step 1), and Bots: creating them, chatting, their notes and instructions, approvals, and workers on this machine.
