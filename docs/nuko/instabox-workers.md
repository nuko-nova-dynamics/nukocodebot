# Worker threads on their own instabox box

Status: design, revised after Gemini 4 Neon's review, 2026-12-09. Decisions on the review are in the last section.

## What Julio asked for

A worker thread or a `delegate_task` child runs on its own fresh instabox box only when Julio asks. Threads stay on the fleet by default (Julio, 2026-12-09: "I don't want it to always run on instaboxes. Just when I say so, it should do it."). His answers (12:43 PM ET, 2026-12-09):

1. Trigger: words in his message ("on instabox", "use instaboxes") apply to that work; a switch on a thread or a project keeps applying until he turns it off.
2. Every worker and every subagent gets its own box: one box per thread.
3. Size by the work: 2 vCPU for light work, 4 by default, 8 for builds.
4. Delete the box when the thread finishes and its PR merges, or when the thread is settled.
5. Sleep when idle, stay awake while an agent works.
6. Built into Nuko's thread launch and `delegate_task`, plus an Executor app with start, list and delete tools for agents outside Nuko.
7. Neon (Antigravity) and Nuko memory on the boxes.
8. If a box cannot start, say so and wait. Never fall back to the fleet silently.
9. A badge on the thread with the box name and its running cost, and a line in the morning brief with the day's box spend.

## What exists

`~/Projects/fleet/scripts/nuko-worker.mjs` (`start`, `list`, `delete`, `check`) makes a box from snapshot `nuko-worker` in workspace Pro, waits for its boot, publishes port 4774 (nginx in front of Nuko on 4773), takes a pairing code over `instabox ssh` and links the box to the calling device's Nuko with full access. Runbook and traps: `~/Projects/fleet/notes/nuko-worker-instabox.md`. It stays as the manual tool; Nuko gets its own in-process implementation of the same steps.

## Design

### Components

| Piece                     | Where                                                                                                                                  | Job                                                                                                                                                                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InstaboxClient`          | `apps/server/src/nuko/boxes/instabox.ts`                                                                                               | Effect service over the device's signed-in `instabox` CLI (`--json`, `INSTABOX_NO_UPDATE_CHECK=1`), replaceable in tests like `NukoGh`. Create (with `--idempotency-key`), get, ls, resize, port publish, ssh, rm.                                   |
| Box controller            | `apps/server/src/nuko/boxes/` on every Nuko server                                                                                     | Provision, link, launch, watch, keep awake, archive, delete, sweep. Owner = the device that started the launch. One layer in the `server.ts` route chain (`// nuko:`).                                                                               |
| Box ledger                | Nuko table `nuko_boxes`                                                                                                                | Box id and name, size, owner, box environment id, thread id, parent thread id, depth, idempotency key, state, observed running intervals, cost, last error. `CREATE TABLE IF NOT EXISTS` (SPEC rule 2).                                              |
| Box option                | `box: { size?: 2 \| 4 \| 8 } \| false` on `t3_thread_launch` and on `delegate_task`'s `target` (one `// nuko:` field each)             | Ask for a new box for this thread. `false` overrides a switch once.                                                                                                                                                                                  |
| Box switch                | Nuko table `nuko_box_switches` (scope thread or project id, size, set by, set at); tool `t3_box_switch`; thread and project menu items | "On instabox" until turned off. Children inherit the switch of the thread that launched them.                                                                                                                                                        |
| Attach tool               | Internal peer tool `t3_peer_box_attach` (like `t3_peer_worker_move`)                                                                   | Lets an owner give a box thread a link to a new child box.                                                                                                                                                                                           |
| Badge                     | `apps/web/src/nuko/boxes/BoxBadge.tsx` in ChatHeader's existing accessory slot                                                         | Box name, size, state, cost so far.                                                                                                                                                                                                                  |
| Spend watcher             | Part of the controller, on by default only on hermes-home                                                                              | Every 5 minutes, `instabox ls --meta role=nuko-worker` across the org (one call, wakes nothing), recording each box's running intervals, whoever started it (Nuko, the fleet script or Executor). Source of the brief line and of the global limits. |
| Brief line                | `boxSpend` in `MorningBriefFacts` (`apps/server/src/nuko/morningBrief.ts`)                                                             | "Boxes yesterday: 5 boxes, 7.2 box-hours, $0.26."                                                                                                                                                                                                    |
| Executor app `nuko-boxes` | Executor org miami-web-ai                                                                                                              | `start`, `list`, `delete`, `cost` for agents outside Nuko.                                                                                                                                                                                           |

### Launch

1. Julio writes "on instabox", or the switch is on. The agent passes `box`; with the switch on, the server adds it whether or not the agent did.
2. Limits first: at most 12 live worker boxes in the org (counted from `instabox ls`, so every device and Executor share it), depth at most 2, and the day's spend under the stop (below). Over a limit, the launch is refused with the reason.
3. The tool returns at once with `status: "provisioning"`, the box name and a request id; nothing blocks an MCP call for minutes. For `delegate_task` this is the normal async task; for `t3_thread_launch` the caller's thread is woken with the thread link, or the error, when provisioning ends.
4. Provisioning: ledger row (`creating`, idempotency key = row id), `instabox create --snapshot nuko-worker --auto-suspend 10m --secrets all --secret-env NUKO_WORKER_OP_TOKEN --meta role=nuko-worker --meta managed-by=nuko --meta owner-env=<me> --meta thread=<id> --meta expires-at=<+7d> --idempotency-key <row>`. Size 2 or 8: `instabox resize --vcpus N --mem-mib M --restart` (measured 2026-12-09: create 8 s, resize to 8 vCPU and running again 32 s). Wait for `worker-boot.json`, publish 4774, take a pairing code over `instabox ssh` (never `exec`, whose output instabox stores), and link in-process with `PeerLinks.link` (full access). The code lives only in the server's memory.
5. A fresh box has no projects. For a project launch, forward `t3_project_clone` and `t3_project_create` to the box for the caller's repository and branch; `RemoteDelegation.resolveRemoteProject` already matches by repository. Remote delegation refuses `isolation: "worktree"`, which does not matter: the box is the isolation.
6. Launch through the existing forwarded paths (`PeerForwarding.call("t3_thread_launch")`, `RemoteDelegation.delegate`). Record the remote thread id.

Any failure marks the row `failed`, deletes the box, and reports the failing step ("box did not boot in 10 minutes"). No retry on the fleet (answer 8). The controller sweeps rows left in `creating` after a restart, using the idempotency key to find or finish the box.

### Nested children

A thread on box A that delegates with the switch on needs box B. Box A holds no instabox credential (a key is org-wide and could delete any box, `jwc-film-gpu` included) and cannot reach its owner, which may be a Mac behind NAT. So the owner pulls:

1. Box A's `delegate_task` with a box writes a pending box request in A's own ledger and returns a provisioning task.
2. The owner already reads A while A's turn runs (see Lifetime). It sees the request, checks limits, provisions box B as above, and calls `t3_peer_box_attach` on A with B's URL and a fresh pairing code. A links B in-process (full access), then launches the child on B with its normal `RemoteDelegation`.
3. B is owned by A's owner: it appears in the owner's ledger with parent A, and its lifetime is tied to A's (below).

No new OAuth scope, no inbound connection to any owner, no Tailscale policy change. Cost: up to one owner read interval (60 s) of extra latency.

### Lifetime and delete

A box thread's settle and pull request events fire on the box's server. The owner reads them through the link only while the box is awake anyway, and never wakes a box just to check:

- While a turn runs: read the box thread every 60 seconds (state, pending box requests).
- While idle: no reads. Pull request state comes from GitHub on the owner (`gh pr view` for the PRs recorded in the ledger when the thread linked them), every 10 minutes.
- Existing Nuko pollers skip managed box links once idle: `linkProbeEveryMs` and `repairLinkedItems` in `linkedWorkerWatches.ts`, so they do not keep boxes awake.

Delete when:

- **Top-level box thread:** the thread is settled, or its last turn ended and every PR it linked is merged.
- **Delegated child box:** its parent thread settles, or the child's run ended 2 hours ago with no open PR. (Delegated children auto-settle when their run ends, so settle alone is not a signal for them.)
- **Finished with an open PR:** keep the box; it sleeps and review fixes run there.

Delete sequence: re-read the thread and stop if `updatedAt` changed; check git on the box (`git status --porcelain`, commits not on any remote) and stop with a needs-Julio item if work would be lost; save an archive on the owner (`~/.nuko/boxes/archive/<box>/`: the full thread read, its PR links, the git state); close the box to new forwarded work and take one last look at the thread and its PRs; then close the box itself to every client (`sudo systemctl stop nginx` on the box, which fronts its published port, so a client paired through "Connect to interact" is cut off too) and list every thread on it once more from its own projection over `instabox ssh`, side chats included, stopping and opening it again if any runs or changed since the list taken before the git check (that first list also asks `t3_thread_list`, whose busy state counts background commands); save the delete checkpoint; unlink; `instabox rm` by id; mark the row `deleted` with the final cost. A delete resumed from the checkpoint asks whether the link is still there: when it is gone, nothing can reach the box: it is closed to clients again and only `instabox rm` is left; when it is there, the checkpoint is dropped and the next pass decides again from the rules as they are then. The archive is a record, not a live thread.

Backstops: each box carries `expires-at` (7 days) in metadata; the sweep deletes expired boxes after the same checks, and boxes with `managed-by=nuko` and `owner-env=<me>` and no ledger row. `--delete-after` caps at 24 hours, which would kill boxes with open PRs, so Nuko boxes do not use it. Boxes without `managed-by=nuko` are never touched.

### Sleep and wake

- Boxes are created with `--auto-suspend 10m`. instabox counts a box as busy while a coding agent runs in it, SSH moves bytes, its CPU has load, or a public port request is in flight.
- While a turn runs, the owner's 60-second reads go through the box's public URL, which counts as use, so a long quiet model call does not let it pause. When the turn ends the reads stop and the box sleeps 10 minutes later. (Tested 2026-12-09: requests every 2 minutes kept a box with a 5-minute idle pause running; see Evidence.)
- Waking: any request through the public URL resumes a box that paused itself, in up to 45 s, answering `503 Retry-After` while it resumes. `PeerMcpClient` fails on any 5xx today, so a Nuko helper retries `502`/`503` for managed box environments for up to 60 s (one `// nuko:` call in `PeerMcpClient`), and waits on box threads keep the runbook's 15 s cap (instabox's proxy answers 502 after about 21 s of silence).
- Upgrade path: instabox activity leases (`PUT /v1/machines/{id}/activity-leases/{thread}`) need an instabox API key on the owner, a new secret Julio has to approve.

### Cost and limits

Pro prices: $0.004 per vCPU-hour and $0.00225 per GiB-hour while running, billed per second; disk $0.0044 per hour while the box exists (the workspace is past its included disk). The spend watcher records running intervals for every worker box in the org every 5 minutes and stores them on hermes-home; each owner computes its own boxes' cost for the badge the same way from its ledger. The brief sums yesterday from the watcher.

Spend stop: when the day's box spend passes $5 (about 150 box-hours at 4 vCPU), new boxes are refused until Julio raises the limit; running boxes continue. The number is a setting.

Webhooks were considered and not used: they need a public HTTPS endpoint, and hermes-home is tailnet-only.

### Neon (Antigravity) on boxes

Fleet rule: never copy one OAuth grant to two machines (PROXY.md: copying a refresh token caused the 2026-09-08 revocation). Neon stays native; the model pool's Antigravity login drew TOS bans.

1. Spike (done 2026-12-09, hopper, agy 1.5.26, dev server only): agy runs a turn from an `antigravity-oauth-token` file with no `refresh_token`. Nuko never refreshes the file; each session spawns its own agy, which reads the file once at start. A replaced file is used by the next session with no restart. agy treats a token as expired about 5 minutes before its `expiry` (new sessions failed with 270 s left, worked with 315 s); an expired token fails with `oauth2: token expired and refresh token is not set`, and the next session after a swap recovers.
2. So: Julio signs in once to a grant used only for boxes. The grant lives on hermes-home in a small token service that refreshes it every 30 minutes and gives each box an access token with at least 25 minutes left, never the refresh token. A timer on the box fetches a new token every 20 minutes and writes the file atomically (temp file, mode 600, rename) with `token{access_token, token_type, expiry, expires_in}`, `auth_method`, `id_token_email`. Each box gets a per-box token for the service when it is linked; `tag:agentbox` alone is not enough.
3. Limit: a single agy turn that runs past its process's token life fails once, and the next turn recovers. Fixing that needs Nuko to restart a session when the file changes; not planned.

### Memory on boxes

hermes-home serves Hindsight (`:8889`), Honcho (`:8001`) and Graphiti (`:8002`) on the tailnet, each behind a key with access to every bank. Boxes get none of those keys. Instead a small memory relay on hermes-home, reachable from `tag:agentbox` on one port, allows recall from and appends to the shared bank only (`nuko-shared`), tagged with the box and thread, rate-limited. The box's Nuko points its memory settings at the relay. This needs a Tailscale policy grant for that one port.

### Secrets

- Nuko code adds no secret. The controller uses the device's own signed-in instabox CLI (fleet-win: its existing key file).
- Pairing codes stay in server memory and travel over `instabox ssh`.
- Julio's items, done 2026-12-09: the Tailscale grant for the relay port (3:50 PM ET) and the Antigravity grant for boxes (6:02 PM ET, held only on hermes-home). Still needed only for leases: an instabox API key.

### Executor app

App `nuko-boxes` in org miami-web-ai, on Executor's instabox account (workspace Pro):

- `start({ size?, name?, purpose })`: refuses above the global box limit (counted with the same `role=nuko-worker` listing); creates from `nuko-worker` (resized for 2 or 8) with `managed-by=executor`, `--auto-suspend 10m`, `--delete-after 24h`; returns name, id, size, hourly cost and the `instabox ssh` command. It does not link the box to any Nuko: a pairing code in a tool result would sit in the caller's transcript.
- `list({ all? })`: its own boxes, or every worker box, with state, age and cost so far.
- `delete({ name, confirm })`: only `role=nuko-worker` boxes; `confirm` repeats the name.
- `cost({ day? })`: spend for a day across worker boxes.

Its boxes count toward the same limit and appear in the brief through hermes-home's spend watcher.

### Failure modes

| Failure                                   | Result                                                                                                                                    |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Create refused (quota, plan, capacity)    | Launch error with instabox's message; nothing left; Nico tells Julio.                                                                     |
| Resize fails (capacity)                   | Box deleted; error names the size; Julio can retry at 4.                                                                                  |
| Boot stalls, Tailscale or 1Password fails | Box deleted; error quotes the boot note.                                                                                                  |
| Link fails three times                    | Box deleted; error.                                                                                                                       |
| Owner restarts mid-provisioning           | Sweep finds the row by idempotency key and finishes or deletes.                                                                           |
| Owner offline (a Mac asleep)              | Boxes pause themselves after 10 idle minutes and cost only disk; cleanup resumes when the owner returns; `expires-at` sweep after 7 days. |
| Unpushed work at delete                   | Box kept, needs-Julio item.                                                                                                               |
| Runaway launches                          | 12-box org limit, depth 2, $5 daily stop.                                                                                                 |

### Upstream merge safety

Code lives in `apps/server/src/nuko/boxes/`, `apps/web/src/nuko/boxes/` and `packages/contracts/src/nuko/boxes.ts`. Shared files get one `// nuko:` line each: the `t3_thread_launch` schema, `OrchestratorMcpTarget`, the route layer chain in `server.ts`, `PeerMcpClient`'s 5xx branch, and ChatHeader's accessory. No upstream auth, migration or delegation logic changes. Eval cases go in `evals/mcp-tool-use/cases/nuko.ndjson`.

## Build plan (pull requests)

1. **Box core:** `InstaboxClient`, ledger, provisioning, `box` on `t3_thread_launch`, async result, wake-aware retries, poller exemptions, limits. Proof: a real box from a thread launch.
2. **Lifetime:** reads during turns, GitHub PR checks, archive, git check, delete, sweep. Proof: delete on settle and on merge.
3. **Delegation and switch:** `box` on `delegate_task`, `t3_peer_box_attach`, nested pull, switch table, tool and menus. Proof: a subagent on its own box, and a nested one.
4. **Visibility:** spend watcher, badge, brief line, spend stop. Proof: badge screenshot; brief line.
5. **Executor app.** Proof: an Executor tool call that starts, lists and deletes a box.
6. **Neon spike and memory relay** (Julio's items gate the last steps).

## As built (2026-12-09)

| Piece                                                          | Where                                         | Notes                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Box launch (`box` on `t3_thread_launch`)                       | nuko#529                                      | Clone runs over `instabox ssh` (a clone through the public URL dies at the proxy's ~21 s limit); a box thread runs on the box's default model.                                                                                                                                                      |
| Delete on settle or merge                                      | nuko#542                                      | Before `instabox rm` the delete stops nginx on the box (cuts off the owner's link and directly paired clients, such as "Connect to interact"), lists every thread including side chats from the box's own database, and checks git.                                                                 |
| Badge, spend watcher, brief line                               | nuko#541                                      | Watcher on with `NUKO_BOX_SPEND_WATCHER=1` (hermes-home).                                                                                                                                                                                                                                           |
| `delegate_task` boxes, switch, nested boxes                    | nuko#548                                      | `target.box` on `delegate_task`; `t3_box_switch` and an Instabox submenu on threads and projects; a box's own child box is made by its owner and attached with `t3_peer_box_attach`, at most two levels deep.                                                                                       |
| Executor app `nuko-boxes`                                      | fleet#120                                     | REST API on the org's existing InstaBox account; boxes get no instabox Secrets.                                                                                                                                                                                                                     |
| `nuko-box-services` on hermes-home (memory relay, Neon tokens) | nuko#532, fleet#123                           | Port 8890, Tailscale grant `tag:agentbox` → `100.105.15.37` `tcp:8890` only. Fixes found in testing: no `PrivateTmp` in the user unit (nuko#539), boot waits up to 60 s for the service (fleet#126).                                                                                                |
| Google traffic through hermes-home                             | nuko#544, fleet#127, fleet#128                | Julio's condition (2026-12-09): Google only ever sees hermes-home's IP. agy runs in a loopback-only systemd scope; a split proxy on the box sends Google hosts (by name; Google address ranges blocked in the kernel) to hermes-home's allow-listed CONNECT proxy and everything else out directly. |
| Snapshot                                                       | `nuko-worker` `sn_agrf2fpr6xmwaq4l2eb7bcyllu` | Saved 6:14 PM ET; agy 1.5.25 copied in from hopper (a box never downloads from Google itself).                                                                                                                                                                                                      |

Proof on real boxes (2026-12-09, ET): thread launch answered from the box in 82 s; settle at 5:29:33 PM, automatic delete at 5:30:03 PM; a Neon (`gemini-4-neon`) turn on a fresh box at 6:16 PM with every Google connection logged on hermes-home's proxy and none refused; a private `git ls-remote` from the same Neon thread going out directly.

## Review by Gemini 4 Neon (2026-12-09) and decisions

| #   | Neon's point                                                                                                                                                | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `--delete-after 7d` is invalid (cap 24 h); bound compute with `--max-run-minutes`.                                                                          | **Taken** for the cap (checked in `instabox create --help`): Executor boxes use `24h`; Nuko boxes use an `expires-at` sweep. **Declined** `--max-run-minutes`: it pauses a box during real work and blocks waking during cooldown; the spend stop and box limit bound runaway cost instead.                                                                                                                                                                                                                                                                                                                                                        |
| 2   | Worker move refuses delegated and scratch threads, is not an archive, drops PR links; polling keeps boxes awake; delegated children auto-settle at run end. | **Taken** (checked `workerMove/peer.ts` and `ThreadSettlementService.ts`): archive export plus a git check before delete, PR checks from GitHub on the owner, child boxes tied to the parent's life, `updatedAt` recheck.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 3   | Peer transport fails on waking boxes; existing pollers wake boxes.                                                                                          | **Taken** (checked `PeerMcpClient` 5xx handling): wake-aware retries and poller exemptions. **Declined for now** leases from day one: they need a new instabox API key (Julio's call); public-URL reads during turns are tried first and leases are the upgrade.                                                                                                                                                                                                                                                                                                                                                                                   |
| 4   | Shelling out to the fleet script is fragile and untestable; blocking MCP calls for minutes; per-device split brain; centralize on hermes-home with REST.    | **Taken:** in-process TypeScript with an injectable `InstaboxClient` and `PeerLinks.link`, async launches, idempotency keys. **Declined** the central service: a box thread must be linked to the device whose agent drives it, and a central broker adds a request channel from every device and a single point of failure. The cross-device needs are covered without it: the org-wide box limit counts instabox's own listing, and the spend watcher on hermes-home sees every worker box. **Declined** REST: every device's CLI is already signed in to Pro; REST needs a new key. The client is one interface, so REST is a local swap later. |
| 5   | The `nuko:box-request` scope churns upstream auth and needs inbound access to owners.                                                                       | **Taken** (checked `AuthMcpClientAccess`): no new scope. Replaced by the owner pulling requests and attaching box B to box A, rather than Neon's per-box token to a hermes-home service (declined with 4).                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 6   | Polling drifts and misses other devices and Executor; use webhooks and usage data.                                                                          | **Partly taken:** one org-wide watcher on hermes-home covers every device and Executor. **Declined** webhooks: they need a public endpoint and hermes-home is tailnet-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 7   | Full memory keys and the 1Password token on boxes are over-privileged.                                                                                      | **Taken:** a narrow memory relay, no memory keys on boxes. The 1Password service token's read and write access is an existing issue, reported to Julio as a follow-up, not changed here.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 8   | Neon token injection is unverified; copying a grant repeats the revocation.                                                                                 | **Taken:** spike first (it passed, see Neon section), per-box token for the token service; no copied refresh token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 9   | The Executor app escapes the limits and the brief.                                                                                                          | **Taken:** same org-wide limit, same watcher.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 10  | Two snapshots (4 and 8) beat resize.                                                                                                                        | **Declined for now:** resize measured 32 s and keeps one snapshot to rebuild. Revisit if resize hits capacity errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 11  | Idempotency, a hard spend stop, more upstream files than claimed.                                                                                           | **Taken:** `--idempotency-key`, a $5 daily stop, and the upstream file list above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Evidence

- `instabox create --help` (CLI 0.8.561): `--delete-after` 1m to 24h; `--idempotency-key`; `--auto-suspend` 5m to 30m on paid plans.
- 2026-12-09, box `lead-resize-test` from snapshot `nuko-worker`: created in 8 s; `resize --vcpus 8 --mem-mib 16384 --restart` running again with 8 CPUs and 15 GiB after about 32 s.
- 2026-12-09, same box with `--auto-suspend 5m`, port 4774 published: an HTTP request to the public URL every 2 minutes kept it `running` for 10 minutes (6 requests, about 12:55 to 1:05 PM ET); after the last request it was `suspended` within about 6 minutes. Box deleted afterwards.
- instabox docs, auto-pause: what counts as idle, what wakes a box, activity leases.
