# nuko-box-services

A small service on the memory host that gives Nuko's instabox worker boxes three things without giving them any of the memory host's keys:

- **Neon (Antigravity) tokens.** It holds one Google grant made for boxes, refreshes it, and hands each box a fresh access token (reusing a cached token for at most 5 minutes so boxes receive close to the full hour). It never returns the refresh token or the client secret. A box's split proxy also calls `/neon/token` when agy refreshes in the middle of a turn (the box answers agy's refresh itself; fleet `scripts/nuko-worker/neon-split-proxy.py`), so a box asks about once an hour more, well under the 6-a-minute limit.
- **Egress for Antigravity.** An HTTP CONNECT proxy on the same port that lets a box reach only Antigravity's Google hosts, from the memory host's address. Google sees the memory host, never a box.
- **Shared memory.** A relay that speaks the part of Hindsight's and Graphiti's APIs a box's Nuko uses, limited to the shared bank (`nuko-shared`), append-only and rate-limited. the memory host's memory keys stay on the memory host.

Design: [docs/nuko/instabox-workers.md](../../../docs/nuko/instabox-workers.md) ("Neon (Antigravity) on boxes", "Memory on boxes"). The box side (socket, boot step, token timer) is in the fleet checkout, `scripts/nuko-worker/` (`box-services.sh`, `neon-token.py`, `units.sh`).

Standard library only (Python 3.12). Files: `server.py` (the service), `make_grant.py` (turns a sign-in into the grant), `nuko-box-services.service` (user unit), `install.sh`, `test_server.py`.

## How a box reaches it

```
box Nuko ──http──> 127.0.0.1:8890 (box) ── nuko-box-services.socket: tailscale nc ──>
  the memory host:8890 ── tailscale serve --tcp --proxy-protocol=1 ──> 127.0.0.1:8890 (the memory host)
```

`tailscale serve` adds a PROXY protocol v1 line with the caller's tailnet address to each connection. The service needs that line: a connection without it (any local process on the memory host) gets 403, unless test mode is on.

A box's Nuko gets (from `/run/nuko-worker/memory.env`, written at boot only when the relay accepts the box):

```
NUKO_HINDSIGHT_URL=http://127.0.0.1:8890/hindsight
NUKO_HINDSIGHT_SHARED_BANK=nuko-shared
NUKO_GRAPHITI_URL=http://127.0.0.1:8890/graphiti
```

No API keys, no bank prefix, no bot banks, no Honcho (Honcho is the model of the owner built from their own messages to bots; boxes have no reason to read or write it). So a box Bot recalls and saves the shared bank only, and Nuko needs no code change.

## Routes

| Route                                                          | Allowed                                                                                                                                                                      | Rate per box                 |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `GET /healthz`                                                 | Anyone; says which bank and engines are configured, nothing else                                                                                                             | none                         |
| `GET /whoami`                                                  | Box callers; answers `{"box", "node"}` from the caller check alone (a box's boot asks it)                                                                                    | 6/min                        |
| `GET /neon/token`                                              | Box callers                                                                                                                                                                  | 6/min                        |
| `POST /hindsight/v1/default/banks/<bank>/memories/recall`      | `<bank>` = the shared bank; fields `query` (≤ 8,000 chars), `budget` (`low` only), `max_tokens` (≤ 8,192), `prefer_observations`, `include.source_facts.max_tokens`, `types` | 60/min                       |
| `POST /hindsight/v1/default/banks/<bank>/memories`             | One item: `content` (≤ 30,000 chars), `document_id`, `timestamp`, `metadata` (≤ 20 short text fields)                                                                        | 20/min                       |
| `GET /hindsight/v1/default/banks/<bank>/memories/list?limit=1` | Nuko's readability check                                                                                                                                                     | 30/min                       |
| `POST /graphiti/v1/search`                                     | Shared group: forwarded. Any other group: `{"facts": []}`                                                                                                                    | 60/min                       |
| `POST /graphiti/v1/episodes`                                   | Shared group: forwarded. Any other group: `{"added": false}`, dropped                                                                                                        | 10/min                       |
| `CONNECT <host>:443`                                           | Box callers; `<host>` one of the allowed hosts below (Antigravity's and Go's), port 443 only                                                                                 | 240 new tunnels/min, 48 open |

Everything else answers 403: other hosts or ports through CONNECT, other banks, `PATCH` (retire), `DELETE` (forget), memory detail reads, Graphiti deletes and fact ends, query strings on recall and retain. All boxes together are also held to 300 requests a minute.

- **Append-only.** The relay prefixes every Hindsight `document_id` and Graphiti episode `id` with `box-<tailnet node>-`, so a box cannot touch a document or episode id that anyone else uses. Hindsight replaces a document retained again under the same id, so the relay also records each box document id with a hash of its content (`~/.nuko/box-services/documents-<bank>.sqlite`): an identical retry is answered as saved without reaching Hindsight, and different content under a used id gets 409. Graphiti skips an episode id it already holds. Graphiti search results give the calling box its own episode ids back without the prefix, so its Nuko's deduplication and `until` dates work.
- **Tagged with the box and thread.** Hindsight memories get metadata `nuko_box` (box name) and `nuko_box_node` (tailnet name). Graphiti episodes get `description: "nuko box <name>"` and keep `author`, which Nuko sets to the box Bot's thread id. Hindsight's retain call carries no thread id, so Hindsight memories are tagged with the box only.
- **What a box Bot cannot do.** Forget or correct a shared memory (`t3_bot_forget` reports that Hindsight did not retire it); use its own bank (Nuko gives it none, since no prefix is set); see other Bots' banks. Graphiti conversation lines for its own group are dropped, so Graphiti learns only what a box Bot saves to the shared memory.
- **Upstream errors.** A non-2xx answer from Hindsight or Graphiti is passed on as its status code with a generic body (`404` and `503` keep their meaning for Nuko); the upstream body is never forwarded.

## Egress for Antigravity

A box's agy runs through the fleet wrapper `scripts/nuko-worker/neon-agy` (Antigravity's `binaryPath` on boxes): agy and everything it starts sit in a systemd scope that the kernel lets reach only loopback, with `HTTPS_PROXY=http://127.0.0.1:8890`, the box's socket to this service. Here, `CONNECT` opens the connection to Google from the memory host. So Google sees the memory host's public address (`<public IPv4>`, or `<public IPv6>` over IPv6, measured 2026-12-09) and one sign-in, whichever box made the request.

- **Allowed hosts** (`EGRESS_HOSTS` in `server.py`, exact names, port 443): `daily-cloudcode-pa.googleapis.com` (turns, model list, usage), `aicode.googleapis.com` (agent configuration), `www.googleapis.com` (account info), `play.googleapis.com` (agy's telemetry), `lh3.googleusercontent.com` (profile picture). These are every host agy 1.5.25 and Nuko's Antigravity code contacted in a full Neon turn with a tool call, plus provider status, model list and usage, captured on another fleet host on 2026-12-09 through a logging proxy while the kernel blocked every other address (no direct attempt was seen). The updater's host is not on the list. Nuko's server itself makes no Google call for an instance with a `binaryPath`: its runtime manifest check and download apply only to the managed runtime.
- **Go's module hosts** (also in `EGRESS_HOSTS`, added 2026-12-09 with the owner's approval): `proxy.golang.org` (Go's default module proxy) and `sum.golang.org` (its checksum database). With them, `go mod download` and `go get` in a Neon thread's shell commands use Go's defaults, including `golang.org/x/*`, `google.golang.org/*` and `cloud.google.com/go`, which have no source outside Google. Limit: proxy.golang.org answers some large module zips (`github.com/aws/aws-sdk-go@v1.55.5` and `google.golang.org/api@v0.247.0`, checked 2026-12-09) with a 302 to `storage.googleapis.com`, which is not on the list, since it would reach every public Cloud Storage bucket. The fleet wrapper therefore sets `GOPROXY=https://proxy.golang.org|direct`, so Go fetches such a module from its git source instead; a redirected module whose source is also a Google host (large `google.golang.org/api` versions) still fails.
- **Same caller check** as every other route. IP literals, other hosts and other ports get 403; DNS answers that are not public addresses are refused.
- **Log:** one line per tunnel, `CONNECT <host>:443 200 from <box> (<tailnet address>): up N, down M bytes in S s`, and one per refusal. Never what goes through. A host agy starts needing after an update shows up as `CONNECT <host> 403`; add it to `EGRESS_HOSTS`.
- **Limits:** tunnels close after 15 minutes without a byte either way (the box's socket unit also ends connections after an hour). New tunnels have their own shared quota (1,200 a minute for all boxes), apart from the memory relay's.
- **What a box Bot on Neon cannot do:** agy runs shell commands itself (Nuko does not offer it a terminal), so those commands are in the scope too. They inherit the proxy, which refuses non-Google hosts: `git push`, `gh`, `npm install` and similar fail from a Neon thread on a box (curl reports `CONNECT tunnel failed, response 403`). Claude and Codex threads on the same box are unaffected.

Test mode can add hosts for a check, never the installed service: `NUKO_BOX_SERVICES_TEST_EGRESS_HOSTS=api.ipify.org` with `NUKO_BOX_SERVICES_TEST_MODE=1` lets `curl -x http://127.0.0.1:18890 --proxy-header 'X-Nuko-Box-Test-Caller: test' https://api.ipify.org` show the address tunnels leave from.

## The caller check, and what it misses

A request is accepted when all of these hold:

1. The connection starts with a PROXY line from `tailscale serve` (so it came over the tailnet to the published port).
2. `tailscale whois` on that address shows a node tagged `tag:agentbox` (cached 60 s).
3. The node's name matches a box in `instabox ls --meta role=nuko-worker --json` whose state is `running`, using the box's own naming rule (`nuko-worker-<box name, first 50 chars>`, from fleet `boot.sh`). The listing is cached 30 s; a miss lists again after 5 s, so a box that just resumed gets in. If instabox cannot be reached, a listing up to 10 minutes old is used, then requests fail with 503.
4. The caller's address is one of the box's own: the service asks the box through instabox (`instabox ssh <box> -- tailscale ip`, cached 10 minutes, asked again on a miss after 5 s). A node can name itself after a running box, but it cannot have that box's addresses, and instabox's channel is authenticated by the memory host's own instabox sign-in. If the box cannot be asked, the request gets 503.

Why this is enough for what the service gives out: a caller must be a running worker box that instabox itself vouches for, the shared bank is already readable by every Bot, writes are append-only and tagged, and a Neon access token lasts an hour and can be revoked with the grant. The Tailscale policy lets `tag:agentbox` reach only this one port and the model pool.

What it misses:

- **Anything running on a worker box is that box.** Every agent and process on a box can call the service as the box; the check tells boxes apart, not programs on one box. That is the intent (the box's Nuko, its agents and its timer all use it).
- **The first request from a box takes longer** (one `instabox ssh`, a few seconds; later ones use the cache). The caller check runs one request at a time, so a slow instabox answer delays other boxes' requests too.
- **Proxy-protocol trust is local.** Any process on the memory host can open a loopback connection and send its own PROXY line. Processes on the memory host already hold the real memory keys, so this adds nothing.
- **Executor and GPU boxes.** Boxes made by the Executor app have no Tailscale and never reach it. a GPU box without metadata `role=nuko-worker` is refused (the caller check requires that role).

## Neon grant

`NUKO_BOX_NEON_GRANT_FILE` (default `~/.nuko/box-services/neon-grant.json`, mode 600, owned by the service user) holds:

```json
{
  "type": "nuko-box-neon-grant",
  "client_id": "…",
  "client_secret": "…",
  "refresh_token": "…",
  "token_uri": "https://oauth2.googleapis.com/token",
  "auth_method": "consumer",
  "email": "…"
}
```

The service refreshes the grant every 30 minutes in the background and whenever a box asks and the held access token is 5 minutes old (or has under 25 minutes left), so boxes receive a token with close to the full hour left; if Google returns a new refresh token it rewrites the file atomically. A box gets agy's token file shape with no refresh token:

```json
{
  "token": {
    "access_token": "…",
    "token_type": "Bearer",
    "expiry": "2026-12-09T20:00:00Z",
    "expires_in": 3412
  },
  "auth_method": "consumer",
  "id_token_email": "…"
}
```

Without the file, `/neon/token` answers `503 {"error": "no grant configured", "retry": false}`. A refresh Google refuses answers 502 without Google's reason (it is in the service log).

The client id and secret are agy's own installed-app client, read from the agy binary by `make_grant.py`: it asks Google's tokeninfo which client minted the sign-in, and keeps the secret Google accepts in a refresh. Nothing about the client is stored in this repo. House rule: the grant lives on the memory host only; never copy it to another machine or to 1Password.

## Install (the memory host, as its service user)

```sh
cd "$CHECKOUT" && git pull --ff-only
bash scripts/nuko/box-services/install.sh
```

It copies `server.py` and `make_grant.py` to `~/.nuko/box-services/`, writes `box-services.env` there once (listen `127.0.0.1:8890`, bank `nuko-shared`, loopback Hindsight `:8889` and Graphiti `:8002`, grant path, absolute `instabox` and `tailscale` paths), installs and restarts the user unit, and prints `/healthz`. The memory keys come from `~/.nuko/service.env` (`NUKO_HINDSIGHT_API_KEY`, `NUKO_GRAPHITI_API_KEY`). It never restarts `nuko.service`. Logs: `journalctl --user -u nuko-box-services` (one line per request: route, status, caller address; never bodies or tokens).

## Tests

```sh
cd scripts/nuko/box-services && python3 -m unittest test_server.py
```

They run the real HTTP server on a loopback port with a fake Hindsight and Graphiti, fake `tailscale whois` and `instabox ls` answers, and a fake Google token endpoint.

**Test mode** checks the relay against the real Hindsight and Graphiti without a box: run a second, temporary instance on another loopback port with `NUKO_BOX_SERVICES_TEST_MODE=1` and a test bank. It accepts a loopback connection without a PROXY line when the request carries `X-Nuko-Box-Test-Caller: <name>`. It refuses to start with the bank `nuko-shared`, and the installed service never sets it.

```sh
set -a; . ~/.nuko/service.env; set +a
NUKO_BOX_SERVICES_TEST_MODE=1 NUKO_BOX_SERVICES_BANK=nuko-test-shared NUKO_BOX_SERVICES_LISTEN=127.0.0.1:18890 \
  NUKO_BOX_HINDSIGHT_URL=http://127.0.0.1:8889/ NUKO_BOX_GRAPHITI_URL=http://127.0.0.1:8002/ \
  /usr/bin/python3.12 ~/.nuko/box-services/server.py
```

## the owner's steps (pending)

Run in one sitting, in this order. Steps 1 and 2 turn on memory for boxes; step 3 turns on Neon. Boxes pick both up at their next boot.

**1. Tailscale policy grant** (admin console, Access controls). Add next to the existing `tag:agentbox` grant for the model pool:

```json
{ "src": ["tag:agentbox"], "dst": ["<memory host tailnet IP>"], "ip": ["tcp:8890"] }
```

`<memory host tailnet IP>` is the memory host (`the memory host`).

**2. Publish the port** on the memory host (the service user cannot run `tailscale serve`, so as root):

```sh
sudo tailscale serve --bg --tcp=8890 --proxy-protocol=1 tcp://127.0.0.1:8890
sudo tailscale serve status
```

To undo: `sudo tailscale serve --tcp=8890 off`.

**3. Google sign-in for the box grant**, on the memory host as its service user, in a new empty home so it touches no other sign-in. Use a Google account meant for boxes (it is the account every box's Neon runs as).

```sh
agy=$(ls -d ~/.nuko/tools/antigravity-acp/linux-x64/versions/*/antigravity | tail -1)
signin=$(mktemp -d ~/.nuko/box-services/signin.XXXXXX)
HOME=$signin AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true AGY_CLI_DISABLE_AUTO_UPDATE=1 "$agy"
#   agy asks to sign in: open the link it prints on the Mac, finish, then quit agy (/quit or Ctrl-C).
python3 ~/.nuko/box-services/make_grant.py \
  --token-file "$signin/.gemini/antigravity-cli/antigravity-oauth-token" \
  --agy "$agy" --out ~/.nuko/box-services/neon-grant.json && rm -rf "$signin"
#   If make_grant.py fails, the sign-in folder stays for a retry; remove it with rm -rf "$signin" when done.
curl -s http://127.0.0.1:8890/healthz          # "neon": true
```

agy has no sign-in subcommand; a first interactive run asks for it. Whether it offers a link you can open on another machine (as Nuko's own sign-in does) was not tried here. If it only tries to open a local browser, do the same in an empty home on the owner's Mac, copy the token file to the memory host over SSH stdin and delete the Mac folder at once:

```sh
# On the Mac, after signing agy in with HOME="$signin":
ssh "$SERVICE_USER@$MEMORY_HOST" 'umask 077; cat > ~/.nuko/box-services/signin.tmp' \
  < "$signin/.gemini/antigravity-cli/antigravity-oauth-token" && rm -rf "$signin"
# On the memory host (make_grant.py removes signin.tmp once the grant is written):
agy=$(ls -d ~/.nuko/tools/antigravity-acp/linux-x64/versions/*/antigravity | tail -1)
python3 ~/.nuko/box-services/make_grant.py --token-file ~/.nuko/box-services/signin.tmp \
  --agy "$agy" --out ~/.nuko/box-services/neon-grant.json
```

**4. Secrets.** None new beyond the grant file from step 3, which stays on the memory host only (not in 1Password, not an instabox Secret). The service reads the memory keys the memory host already has.

**Check** after steps 1 to 3, from a new box (`bash "$FLEET_CHECKOUT/scripts/nuko-worker.sh" start`): `instabox ssh <box> cat ~/.nuko/worker-box-services.json` shows `"memory": "on (nuko-shared)"` and `"neon": "on"`; on the memory host, `journalctl --user -u nuko-box-services -n 20` shows the box's requests with 200.
