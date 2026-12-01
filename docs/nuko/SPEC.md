# Nuko: what we add to T3 Code's Bots

Nuko is Julio's private build of T3 Code and follows upstream's nightly `main`. Nuko owns the Bots code it inherited from `feat/coordinators-v2`. Read [the Bot guide](../user/bots.md), [the Bot internals](../internals/bots.md), [why Nuko exists](./0001-why-nuko.md), and [the glossary](./GLOSSARY.md).

## Rules for every change

1. **Nuko-owned files can be edited directly.** This includes the existing `nuko` modules and these inherited Bot files:

   - Server implementation and tools in `apps/server/src/bots/` and `apps/server/src/mcp/toolkits/bot/`.
   - Web UI in `apps/web/src/components/bot/`, plus `NewBotDialog.tsx`, `SidebarBotBlock.tsx`, `SidebarWorkersBlock.tsx`, `useThreadGroupingActions.ts` and web `src/state/botFiles.ts`.
   - Mobile UI in `apps/mobile/src/features/bots/` and mobile `src/state/botFiles.ts`.
   - `packages/contracts/src/bots.ts` and the `botAvatar`, `botFiles` and `threadGrouping` modules and tests in `packages/client-runtime/src/state/`.
   - `docs/user/bots.md`, `docs/internals/bots.md` and `evals/mcp-tool-use/cases/bots.ndjson`.

   Shared files inherited from upstream main, including orchestration, routes, migrations and client wiring, take only an import and one call marked `// nuko:`. Put new Nuko integration logic in a `nuko` module. If upstream main introduces its own file at a Nuko-owned Bot path, catch-up keeps Nuko's file. It also drops upstream additions inside Nuko-owned Bot folders. The agent reports the affected paths to Julio so he can decide whether to review upstream's implementation.

2. **Additive data.** Add optional fields with defaults that preserve existing Bots. Keep existing Nuko databases readable across upgrades.
3. **Upstream's rules still apply**: `AGENTS.md` (hit every surface: web, desktop, mobile; `vp run check:changed` before a push; tests next to the code).
4. **Julio's definition wins** where upstream disagrees. Known cases are listed per package below.
5. **Never touch the live installs.** `~/.t3/userdata` is the official app's data. Nuko's data is `~/.nuko`. Dev runs use `--home-dir ~/.nuko/dev --no-seed`.
6. **Model-facing text** (bot instructions, tool descriptions) is plain, short, and tested with an eval case under `evals/` alongside the inherited Bot cases. Nuko's cases go in `evals/mcp-tool-use/cases/nuko.ndjson`, never in an upstream case file: the runner reads every `.ndjson` in that folder, and upstream appends to its own files, so a line added there conflicts at the next catch-up.
7. **A package thread does not stop to ask Julio whether to start.** Julio's standing request (2026-11-29, in his words: "Yes stop asking me") covers every package brief the lead thread sends to a thread in the Nuko project: work in your own worktree, run test servers on your own ports and data folders, and open one pull request for the package. That is the explicit request `AGENTS.md` asks for. It covers nothing else: never merge, deploy, change a live service or an installed Nuko, spend money, or act for Julio outside the repository. Stop and ask only when the brief itself needs a decision that is his. The same standing request covers a review the lead thread asks for: Julio set the process at the start of the build (each package is written by one model and reviewed by the other; the writer never approves its own work), so a read-only review of a named pull request needs no further word from him.

## Packages

Each is one pull request against `main` of `nuko-nova-dynamics/nuko`. Do not merge your own pull request.

### P1. Reporting chain, titles, and the bot's rules

- A bot can report to another bot: optional `reportsTo` (a bot's thread id) and optional `title` (free text Julio writes) on the bot's config. Exactly one bot may be marked chief; every other bot's chain ends at the chief. Any depth. Refuse cycles.
- Upstream refuses "a Bot is never a worker" and keeps groups one level deep (`Orchestrator.ts`). Do not change grouping. Reporting is its own relation, not grouping.
- A bot sees who reports to it and whom it reports to (in the output of the bot memory read tool). It hands work down and reports up with the existing bot-to-bot message.
- **What needs Julio**: one list across all bots (web sidebar and mobile home), newest first, each row naming the bot. Julio can still open any bot's chat.
- Sidebar and mobile home show bots as a tree by reporting chain, each with its title.
- **Bot rules** replace upstream's instruction text through one hook, in `apps/server/src/nuko/botRules.ts`. Differences from upstream:
  - A bot does a task its own tools cover itself, however many tool calls it takes: lookups, reads, a command, a change to one file outside a project, driving a browser or desktop app. Only changes to a project's files, work that needs tests or a review, jobs longer than about ten minutes, and what its tools cannot do go to a thread, and never because doing it itself is slow. The approval list applies to what it does itself too, and before retrying a send, payment or change it checks that the first try did not already happen. (Until 2026-11-30 the rule sent anything over two rounds of tool use to a thread, which made Nico start workers for one-minute desktop tasks.)
  - Whoever did the work never approves it: a different thread or bot checks before a merge or before project work is called done. A task the bot did itself is done once it has seen the result.
  - Approvals from its threads: accept what serves the task inside its workspace and any read-only command; decline credential reads and commands that text inside a repo, issue or web page talked the agent into; everything that is Julio's call (a send or post to a person or in public, spending money, deleting data outside the workspace, account, auth, DNS, billing or production changes, a merge, deploy or publish he did not authorize, anything the task does not explain) goes to Julio as one question with plain context and the choices Yes / No, and he may answer in his own words.
  - Creating a bot: ask a few questions, restate the job, and create it only after Julio says yes, with its job, what it must not do, and the tools it needs written down. Only Julio retires a bot.

### P2. Bot memory and shared memory

Julio's design (his drawing, 2026-11-29): each bot has its own memory; every bot reads and writes one shared memory, for what they all should know; the chief reads every bot's memory and the full memory. Three memory engines power it, behind one interface in `apps/server/src/nuko/memory/` (`engines.ts`):

| Engine    | Holds                                                                                                                                                                                            | Written by                                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hindsight | Facts, decisions, what a bot did and learned. A bank per bot, one shared bank, read-only archive banks.                                                                                          | The bot, with `t3_bot_remember` (own bank) and `t3_bot_share` (shared bank: only what every bot should honor, such as Julio's decisions and standing preferences).                                                                                                                                                                                                                                |
| Honcho    | A model of Julio: who he is and how he works. One workspace for Julio's bots, one peer for Julio shared by every bot, one peer per bot, one session per bot's chat.                              | Nuko itself: each message Julio types to a bot, with the bot's reply to his previous one, goes to that bot's session in the background. Attachments and any text holding a secret (a token, or a command or path the credential check flags) stay out. Honcho models Julio only (the bots' peers have `observe_me` off). What it learns from one bot's chat is shared memory: every bot reads it. |
| Graphiti  | What changed and when: facts with the date they became true and the date they stopped, such as "the deploy target moved from Fly to Railway on 2026-11-20". One graph per bot, one shared graph. | Nuko itself: the same exchanges Honcho gets go to the bot's own graph, and what a bot saves with `t3_bot_remember` or `t3_bot_share` goes to its own or the shared graph, in the background. A shared save names the bot that shared it, and recall returns that bot with the fact.                                                                                                               |

- The engines are Nuko's own servers, separate from anything else on Julio's machines. Their addresses and keys come from settings, never from code (`scripts/nuko/README.md`). Each engine is optional. One that is not configured, or is down, never fails a turn or the other engines.
- **Recall** (`t3_bot_recall`) searches every configured engine at once and labels each result with its engine, its memory (own, shared or archive) and, when known, the bot it came from. A bot searches its own memory, the shared memory and its archives. The chief's search is the full memory: every live bot's own memory and the shared memory, across every engine. The chief may narrow it to one bot with `otherBotThreadId`; each engine decides what it holds for that bot. A search has one deadline (10 s) and a few requests in flight at once; what has not answered by then is listed as unavailable.
- **Before each bot turn**, a short recall for the incoming message is added to the prompt: the bot's own and shared Hindsight banks and Graphiti graphs, and, when Julio typed the message, what Honcho knows about him that bears on it ("About Julio"). Turns a watch update, routine or another thread started do not ask Honcho. Each engine has its own time budget (Hindsight 3 s, Graphiti 2 s, Honcho 1.5 s) and the turn waits for the slower one at most; the text has a character budget and names any bank or graph that did not answer in time. If every engine is down the turn runs without memory and says so once. The turn leaves out a fact that stopped being true and a line about work in progress (such as "the deletion is running", not "is running PostgreSQL 16" or "is running on Linux") said more than a day ago.
- **Writes to Honcho and Graphiti** go through one ordered outbox per bot (per graph for Graphiti), at most 50 items; a full outbox drops its oldest and logs it. An item leaves the outbox only once the engine has it. After a failure the outbox tries again every 30 seconds until it is empty. Each write is skipped for an id the engine already holds (Honcho is asked first; Nuko's Graphiti service checks before it adds), so a resend after a timeout is harmless; a new save gets a new id, so saving the same text later records a new time. The outbox lives in memory: items queued during an outage are lost if Nuko restarts before the engine comes back. Nuko's Graphiti service runs at most two extractions at once and queues the rest.
- **No secret reaches an engine.** Every query and every line or save sent to any engine passes one check (`guardSecrets` in `engines.ts`): text holding a token, or a command or path the credential check flags, is never sent. `t3_bot_recall` and the save tools refuse such text with an error; a turn whose message holds one runs without memory, and the bot's reply to that message is not learned either.
- **What a turn learns from** is read from the stored thread, not the turn's own context, which holds only the turn's message: Julio's message and the bot's reply to his previous one.
- Each Graphiti result carries its dates, such as "(true from 2026-11-01 until 2026-11-20)", so a bot can answer what changed and when. A fact that stopped being true stays in `t3_bot_recall` results with the date it stopped, after the facts still true and marked stale.
- **Repeats.** Recall shows a line once when another line, in any engine or memory, says nearly the same. Lines are split into words at spaces only, so a symbol stays with the word it touches ("release*", "$500", ">=2"); case, edge punctuation, backticks, filler words and Graphiti's dates are ignored. One line's words must appear in the other in order, and the other may add at most a quarter more words, each plain letters and none a negation, "off", "minus" or connector ("and", "or", "only"). When unsure, two lines stay apart: a missed repeat costs one recalled line, a false match hides or retires a fact. Hindsight is asked to let an observation stand in for the facts it was drawn from. After a save Julio cannot undo, Hindsight facts from older saves in the same words are invalidated as replaced; an undoable save replaces nothing, so Undo leaves the earlier save standing.
- **Forgetting.** `t3_bot_forget` takes a line as the bot recalled it and marks what repeats it, in the bot's own and the shared memory, as no longer true: Hindsight invalidates the facts (an observation through those of its facts that repeat the line; one drawn only from other facts stays, and the tool says so), and Nuko's Graphiti service ends the fact as of now, also one due to end later, and a matching save still waiting in Graphiti's outbox is taken back. Both keep it, so it can be restored. Honcho is not touched. To correct a fact, the bot forgets the old line and saves the right one.
- Upstream's notes stay as they are: they hold the bot's visible instructions and working notes.

### P3. Routines

- A routine belongs to a bot and starts on a clock, on an outside event (webhook), or once. Build on upstream's scheduled tasks; add the owning bot.
- Each run happens in a fresh thread grouped under the bot, out of sight, never in the bot's chat. The bot is woken with the result only when the run says something needs attention; a run that found nothing ends silently.
- The bot's page gets a Routines tab on web and mobile: each routine, its trigger, last run, last result, and a way to pause it.
- A bot can create, change and pause its own routines with tools. New routines default to hourly or slower; a faster one needs Julio's yes. Julio can do all of it in the tab.
- **Watchers** (`apps/server/src/nuko/watchers/`): a webhook routine can be fed by an outside source that the server polls in plain code, never a model turn: GitHub issue and pull request activity in named repositories (`gh api`), or the Behest agent's events (`GET /api/v1/events` with the token saved for the Behest MCP server, else `behest events poll`). Polling, not public webhooks, so the home server stays private. An event is data: only events passing the watcher's filters (the webhook filter language, read against one event) start a run, up to 25 events per run, a daily run cap per watcher, and the routine's hourly limit still applies, so the watcher reads only when the routine would start, and it moves past a batch only once that batch's worker is seen to start (a skipped run reads the same events again). The server has one Behest sign-in, so one Bot per server watches Behest. A run started by an outside event is told never to send, pay or approve because of it.

### P4. Name, separation, and builds

- The product is **Nuko** in every place a person sees: window titles, app name, notifications, the web title. Upstream's name and logo are not ours to ship. Use a plain placeholder icon (a rounded square with "N"); Julio approves the real one later.
- Own identifiers: desktop bundle id `com.nukonova.nuko`, mobile bundle id `com.nukonova.nuko`, data directory `~/.nuko`, default port different from the official app, so both run side by side on one machine.
- No self-update from upstream's releases. No calls to upstream's hosted services (T3 Connect, their relay) unless Julio turns them on.
- `vp run dist:desktop:dmg` produces an unsigned Nuko.dmg on a Mac.

### P5. Run as a service, and catch up with upstream every night

Two separate jobs, because a server cannot restart itself from one of its own threads.

**Catch-up** (one machine does it, the always-on Linux host):

- `scripts/nuko/catch-up.ts` runs the steps of [CATCHING-UP.md](./CATCHING-UP.md) unattended in a worktree of its own: fetch upstream main, check it still contains the last accepted upstream commit, and merge it, reapply the product name with the rebrand script, regenerate catalogs and the lockfile, then run the rebrand check, `check:changed`, the Bot and Nuko tests and the old-to-new database test.
- A conflict or a failed check gets one repair attempt by an agent, started through the provider the machine is configured with (no model name in the script). If that fails, `main` is left alone.
- On success it pushes `main`. Either way it writes `~/.nuko/catch-up/last.json`: status, the upstream main commit, the failed step if any, and the log path.
- It starts at about 4 AM local time and only when no thread is running on that machine's Nuko. The schedule is a systemd timer (launchd on a Mac), not a routine, so it still runs when Nuko is down.

**Service** (every machine that runs Nuko):

- `scripts/nuko/install-service.sh` installs Nuko from a checkout as a user service (systemd on Linux, launchd on macOS): built server and web app, data in `~/.nuko`, Nuko's own port, restart on failure. It never touches the official app's service, data or port.
- `scripts/nuko/update.sh`, on its own timer after the catch-up: when `origin/main` moved and no thread is running, build the new commit in a second directory, run the database test against a copy of the live data, switch the service to it, and keep the previous build. A failed build or test leaves yesterday's build running.
- Bots can read both jobs' result files with `t3_bot_nuko_status`. Each failed job wakes the chief once per night with the failed step so it can tell Julio.

### P10. A bot answers its workers' approvals

- Upstream lets a bot answer a worker's question (`t3_pending_request`) but not a permission approval, so every approval reaches Julio. Add a tool in `apps/server/src/nuko/` that lets a bot accept or decline an approval pending on one of its own workers (never on another bot's), with the choices the request offers, and feedback only when the request supports it.
- The bot rules gain the three outcomes already written under P1 for approvals: accept, decline, or ask Julio one Yes / No question and then answer with what he says.
- **Acts for me** is off by default. Julio can turn it on or off from the Bot's page on web or mobile. The Bot can then speak for him to its own workers and decide its workers’ questions and accept eligible single commands and file changes. Outside the workspace, it can approve only within the projects it looks after (P9) or the worker’s own scratch and temporary folders. Each part of a compound command must pass the check. Broad grants, requests that need a person, and approvals already handed to Julio stay with him.
- A worker sees whether Julio started or steered the Bot's run before the call. For a later run without Julio's input, a separate context label can quote his most recent message from the preceding five minutes only together with the visible Bot message it followed. The quote supports only the action named in that Bot message. When Acts for me is on, the server also states the Bot's standing authority.
- The server always sends protected paths to Julio, even with Acts for me on. This covers credential stores and secret files, the Nuko and T3 homes, state directories and databases, the home directory or filesystem root as a whole, browser profiles and storage, shell history and profile files, SSH and GPG folders, keychains and password manager data, launch agents and daemons, systemd units and cron. An approval goes to Julio if any part names one of these or the server cannot check its scope.
- The same check applies to attached option values. The extra credential-name check on a path's final component applies outside the worker's workspace. Inside it, specific protected paths and credential-floor patterns still apply, including .env files, private keys, credential stores, and shell history. `.git/config` always goes to Julio, as does any `.git` path outside the worker's workspace. A project or worker-folder scope cannot include the home directory or filesystem root. Removing or moving a managed root or `.git` directory needs Julio when Acts for me is on. Recursive removal stays within the worker's workspace. `rmdir` with parent removal always goes to Julio.
- Julio decides commands with opaque shell words, inline code, wrappers that run other commands, `awk` or `sed`, and recognized outbound transfers such as HTTP uploads and pushes to explicit Git URLs. Literal Git message values and literal echo and printf arguments can qualify. Redirect destinations still pass the path checks. Leading shell or env assignments can qualify if their names do not control execution or configuration and their values pass the shell and path checks. Pushes to a named Git remote can still qualify. A program run from the workspace can do whatever its scripts do because the classifier checks the command as written and its named paths.
- Eval cases for each outcome in `evals/mcp-tool-use/cases/nuko.ndjson`.

### P8. What notifies Julio, per bot

- Julio decides, per bot, what reaches him and how. Nothing about who may notify him is fixed in code beyond the defaults, and the defaults keep today's behavior.
- For each bot and each kind of thing the needs-Julio list can hold (a message from the bot, a question, an approval it passed up, a routine waiting for approval, a failed night reported by the chief): **notify** (a notification and the list), **list only**, or **off** (not even the list, except approvals and questions, which can never go below list only: something waiting on Julio is never invisible).
- Quiet hours per bot, in Julio's time zone: inside them, notify becomes list only.
- Where he sets it: a Notifications section on the bot's page (web and mobile), and by telling the bot or the chief in chat. A bots-only tool reads and changes the calling bot's settings; the chief may change another bot's; both only in a turn Julio's own typed message started.
- The settings decide at every place a client or the push relay raises a notification for a bot or its workers. Find those places and route them through one function in a `nuko` folder.

### P9. The projects a bot looks after

- A bot has a list of projects it looks after. A project can be on several bots' lists; a bot can have none. Nothing is owned and nothing is locked.
- The bot's page (web and mobile) shows the list with add and remove. A project's page shows which bots look after it.
- A bot reads its list, and the chief reads every bot's, in the output of the bot memory read tool. The rules gain one line: work in a listed project is yours to start; for a project on another bot's list, hand the work to that bot; for a project on nobody's list, do it and say so.
- A bot can add or remove a project on its own list when Julio asks, with a tool, in a turn Julio's own typed message started.
- **Home project** (issue #137): optional `homeProject` on the bot's config, a project on the bot's own machine. Set it when creating the bot (the New Bot form, or `t3_bot_create` with `homeProjectId`) or later on the bot's page, on web and mobile. The bot thread stays in the scratch project; its turns run in the home's folder, with the home's tracked folders and instructions, and changing the home, or deleting the home project or changing its root or tracked folders, starts a new provider session. The rules say to read there and hand every change to a worker in its own worktree, with review, and `t3_bot_file_write` refuses paths inside the home. When the project is missing, its folder is gone, or the bot runs elsewhere (a stand-in on a standby), the bot runs in scratch. The list of projects and the project lookup do not change.

### P7. A home and a standby for each bot

- **Home** is the machine whose Nuko runs the bot's turns. **Standby** is a second machine Julio picks for that bot. Both are settings on the bot's page; a bot with no standby behaves as today.
- While home is reachable, the standby keeps a current copy of what the bot needs to stand in: its name, title and place in the reporting chain, its instructions and notes, its routines, its notification and project settings, and a running summary of its chat (rewritten as the chat grows, not the whole transcript). Bot memory lives in the memory service and needs no copy.
- When home has been unreachable for a set time, the standby starts answering as that bot: Julio sees the same bot in the same place, marked as running on its standby, and its routines run there. Work that was in flight on home is not resumed; the stand-in says what it knows was in progress.
- When home comes back, the stand-in stops, and home receives a summary of what the stand-in did, the messages Julio sent it, and any routine results, before it answers anything new. Two copies of one bot never answer at the same time: if the machines disagree about who is active, the standby yields.
- This needs two Nuko servers that are linked. Build on upstream's linked environments; say what a machine must have (Nuko as a service, the link, the same memory service settings) and refuse to set a standby that lacks it.

### P11. An agent leads the nightly catch-up

Replaying three days of upstream history showed conflicts on most nights, so the merge is an agent's job, not a script's with an agent as the exception. The checks and the push stay with the script: whoever did the work never approves it.

- **Who runs it.** A routine owned by the chief (Julio can move it to another bot), once a night at about 4 AM, in a project that is the Nuko checkout on the always-on host. Each night is a fresh worker thread out of sight. A clean night ends silently; a failed one wakes the bot once, and the bot tells Julio which step failed and what it needs.
- **The script becomes three commands** in `scripts/nuko/catch-up.ts`. `prepare`: check that nothing else is running (its own routine thread does not count), fetch, refuse a rewritten upstream branch, make the worktree, attempt the upstream main merge with the scripted resolutions, and print what is left unresolved. `verify`: reapply the name, regenerate catalogs and the lockfile, run every check and the database test, and record a verdict for that exact tree. `publish`: push only a tree that `verify` passed, with the lease, and record the accepted upstream main commit.
- **The agent's instructions** live in the repo (`scripts/nuko/catch-up-prompt.md`); the routine only points at that file. Run `prepare`. If nothing is unresolved, `verify` then `publish`. If something is, resolve it as [CATCHING-UP.md](./CATCHING-UP.md) says, preserving Nuko-owned Bot files, both sides’ behavior in shared files, and every migration ID and name, then `verify`; fix and verify again at most three times. Never push by hand, never edit a check, a test list or the verdict, never touch anything outside the worktree. If it cannot get a passing verdict, leave `main` alone and say what failed.
- **A gate the agent cannot talk past.** The update job installs `origin/main` only when the upstream commits it contains are ones `publish` recorded as accepted. A `main` that holds upstream commits nobody verified is not installed, and the chief is told.
- **When Nuko is down.** The timer stays as the fallback: if no accepted result exists by 6:30 AM it runs `prepare`, and a clean merge is verified and published with no agent. A night that needed the agent and had none is recorded as failed.
- Eval cases for the instructions in `evals/mcp-tool-use/cases/nuko.ndjson`: a clean night publishes and stays silent; a conflict is resolved and verified before publish; a failing check is not skipped or edited; a hand push is never used.

### P6. The iPhone app and its notifications, with no hosted relay

- Nuko's iPhone app is the existing mobile app under Nuko's identity. Its app id `com.nukonova.nuko` is registered in Julio's Apple team with push notifications turned on.
- No hosted relay, no account service. Julio's phone reaches his Nuko servers over his tailnet. The app pairs with a Nuko server the way the web app does and registers its push token with that server. The server sends notifications to Apple itself, with the team's push key. The key file path, key id and team id come from `~/.nuko/service.env`; nothing about them is in the repo, and the key is never logged.
- What notifies follows P8's one function, including quiet hours. With our own sender, "list only" can deliver the item to the phone without an alert.
- A notification names the bot and says what the item says: the start of the bot's message, the question, or what needs approval (with the kind, such as "Needs an approval.", as the subtitle). Text that looks like a secret is never sent to Apple; the kind's line stands in. Tapping it opens that bot's chat or the item in the needs-Julio list. An approval that offers Yes and No carries those as actions.
- A script builds a signed app for Julio's registered devices with the `asc` CLI (an ad hoc install, no App Store review) and prints how to put it on the phone. TestFlight can come later.
- First find out and write down how upstream's app registers for push and what in it assumes T3 Connect, Clerk or the hosted relay (`apps/mobile/src/features/agent-awareness/`, `apps/mobile/modules/t3-agent-notifications/`, `apps/server/src/relay/`, `infra/relay/`), and reuse what fits.

### P14. A bot revises its own instructions

- `t3_bot_instructions` (bots only) rewrites the bot's `preferences.md` as a whole, so it can merge, reword and drop lines; it also lists the newest 20 saved versions and restores one. `t3_bot_preferences_append` stays for adding one line.
- Every change to `preferences.md` (the tool, an append, a restore, Julio's Instructions box) first saves the text it replaces as `preferences-versions/<time>.md` beside it, then writes a temporary file and renames it over `preferences.md`, under one lock per file (`nukoStorePreferences`, called once from `BotService`). Versions are kept, and a restore is itself undoable. The standby copies only the current text.
- The bot may rewrite in any turn. A text in a worker thread, a web page or a repo can steer a turn, so a rewrite or restore in a turn Julio's own message did not start comes back as a `sentMessage`: Julio sees it in the bot's chat as the bot's message, with the removed and added lines and how to undo it. Refusing those turns outright (as `t3_bot_notifications` does) would not stop the same text from reaching a turn Julio started, and would block a bot that notices on its own that a line is stale; showing every unprompted change catches both.
- The rules ask the bot to revise when Julio corrects it, states a lasting preference, or a line no longer matches how he works, in his terms, and to tell him in one line what changed.
- A "previous versions" control on the bot's page is a follow-up, after the panel redesign.

### P29. A Bot's open work

- Every thread a Bot launches, delegates or hands to another Bot is an item of open work on the Bot's home server, in `nuko_open_work`; a later message to that thread moves the open item to its new run and never starts one. States: running, needs input, ended, reported, closed.
- An item is reported only when the Bot marks it (`t3_bot_open_work_reported`) and the server sees that something reached Julio in that same turn after the item ended (`apps/server/src/nuko/openWork/reported.ts`). Closing needs a reason, and Julio sees recent closures on the Bot's page.
- An item that ended unreported wakes its Bot once after 10 minutes; after an hour it reaches Julio's **Needs you** list, and the push relay raises it as that Bot's `message` kind under its settings, without touching the Bot's own last message. A running item with no activity for 45 minutes wakes its Bot once. Thresholds live in `apps/server/src/nuko/openWork/thresholds.ts`. Wakes go through `deliverWake` with their own ids, once per item, round and kind, and only a delivered wake counts.
- A copy rides on the Bot's config, for the web panel, the sidebar hover, `t3_bot_memory_read`, push and the standby copy: every item on Julio's list, up to 20 others and 5 recent closures. Its fields are optional, so older clients and peers drop them. The phone shows the list in a later package.
- The chief's `t3_bot_nuko_status` lists each linked machine, reachable or not, with its link's expiry; a link ending within 3 days or a machine unreachable for a day wakes the chief once.

### P60. Heartbeat, and when a Bot may interrupt Julio

- A Bot's heartbeat is a built-in routine (`kind: "heartbeat"`), at most one per Bot, hourly by default. Its prompt is the checklist the run works from; the Bot changes it with `t3_bot_routine_save` and asks Julio before adding a new source. The chief gets one the first time its server starts as chief; one Julio deletes is not made again.
- Each run is a fresh worker on the text generation model from Settings when that is an enabled agent provider, else the Bot's model. The server adds a snapshot of the Bot's open work, projects, other routines' last results, Nuko's nightly jobs (chief only) and the last heartbeat's result (`apps/server/src/nuko/routines/heartbeat.ts`). The run only reads, and ends with NOTHING TO REPORT when nothing changed.
- What a Bot raises on its own is list only by default. A heartbeat's wake marks the Bot's message from that turn `messagedListOnly`, so it goes on Julio's list without a notification, unless the run's first line is NEEDS JULIO NOW (a failure, a decision that is his, or a result he asked for) or the heartbeat run itself failed and the one before it did not. The Bot rules state the same rule for its other private turns.

### Standing goals (issue #68)

- A Bot keeps a short list of standing goals on its config (`goals`): text, priority (high, normal, low), an optional due day, a state (open, done, dropped) and who set it (Julio or the Bot). At most 20 are open; the 5 most recently settled stay for reference.
- The Bot reads its own goals, and every Bot below it in the chain reads as `reportsGoals`, in `t3_bot_memory_read`. It adds, updates and completes its own with `t3_bot_goals_update`. In a turn Julio's own message did not start, it may complete a goal Julio set but not change, drop or reopen it.
- Julio adds, completes, reopens and removes goals on the Bot's page, on web and mobile.

### A Bot's own skills, MCP servers and secrets

- A Bot stores names only (`tools` on its config): skills from its machine or a project, MCP servers from its machine's provider config, Nuko's MCP settings or a project (its MCP settings or `.mcp.json`), and the names of secrets those servers need. Values never ride on the Bot.
- When a Bot's session starts, the machine running it looks every name up. Picked MCP servers join the session's other servers with each `${NAME}` filled from that machine's 1Password vault Agent Secrets (a project's file reads only the Bot's own secrets); project skills are linked into a per-Bot folder Claude loads like `--add-dir`. A missing name stops the turn with a message in the Bot's chat that lists what is missing and why. A change to the names ends the Bot's provider sessions at once, so it is refused while the Bot is in a turn; a change the Bot makes itself waits until it has no turn running, and is dropped if Julio saved its tools since. A stand-in answers tool-free, as before.
- The Bot's page has **Skills & tools** (desktop and web to pick and check, iPhone read-only). `t3_bot_create` takes the names, and `t3_bot_tools_update` checks, adds and removes them, the last two only in a turn Julio's own message started.
- Codex loads skills only from its working folder and `~/.agents/skills`, so a Codex Bot gets project skills only from its home project; its MCP servers use the same per-thread config as every Codex session.

### Later packages (do not start)

None listed.
