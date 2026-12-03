# Dreaming: how agents consolidate memory between sessions, and what Nuko's Bots should do

Research for Julio, read on 2026-12-01. Only the replay script from build step 1 is built.

"Dreaming" means work an agent does while nobody is talking to it: it reviews what happened, then consolidates, prunes or rewrites its memory and instructions.

## Short answer

- **Shipped and documented:** Codex memories (two phases, open source), Devin's daily dreaming, OpenClaw's nightly dreaming, Anthropic's Dreams API for Managed Agents (research preview), Grok Build's `/dream`, Letta's sleep-time agent, Hermes Agent's background review and skill curator.
- **Present but gated:** Claude Code's auto-dream. The code is in the shipped binary. A server flag decides whether it runs, the official docs do not mention it, and it is off on this machine.
- **No dreaming found:** Grok Bot, Muse Code, ChatGPT (no documented offline job), Windsurf Cascade. Cursor removed its Memories feature.
- **What the products agree on:** run after the work is idle, not after every turn; read transcripts plus the existing memory; write small sourced entries; keep the old version so a bad run can be undone.
- **What goes wrong:** the consolidator stores wrong details as fact, promotes noise from automated turns, and silently deletes things. The research papers measure the first; OpenClaw's and Hermes's issue trackers show the other two.
- **Recommendation:** a nightly dream routine per Bot that only proposes changes. The Bot applies them with the tools and undo paths it already has, and Julio sees one line with the diff. Details are in [Recommendation](#recommendation).

## How I checked

Each claim below is marked by how it was verified:

- **Read**: I opened the source in this session. For web pages this was through a fetch tool that extracts text with a small model, so short quotes come from that extraction. The Claude Code memory page, the Anthropic Dreams page, the Codex and Hermes repo files, and the local binaries were read as raw text.
- **Reported**: a research subagent opened the source and quoted it; I did not re-read it. Treat these as pointers.

I spot-checked four reported claims against their sources (Devin's memory page, Hermes's curator and memory docs, and two paper abstracts) and all four held.

## Claude Code

**Read:** the [memory docs](https://code.claude.com/docs/en/memory), the [docs index](https://code.claude.com/docs/llms.txt), the Claude Code 2.1.333 binary on this machine, `~/.claude.json`, and [issue #86209](https://github.com/anthropics/claude-code/issues/86209).

- **Auto memory is documented; dreaming is not.** The memory page describes auto memory: Claude writes one markdown file per memory under `~/.claude/projects/<project>/memory/`, with a `MEMORY.md` index whose first 200 lines or 25 KB load at session start. The page has no occurrence of "dream" or "consolidat", and no page title in the docs index mentions either.
- **The binary contains auto-dream.** Its settings schema has `autoDreamEnabled`: "Enable background memory consolidation (auto-dream). When set, overrides the server-side default." The prompt begins "You are performing a dream — a reflective pass over your memory files" and has four phases: Orient, Gather recent signal, Consolidate, Prune and index. I read the phase headings, not their full text.
- **When it runs.** The gate code defaults to 24 hours and 5 sessions since the last consolidation, both overridable by a server flag (`tengu_onyx_plover`). It scans at most once every 10 minutes, appears to leave the current session out of the count, skips when a permission rule would refuse memory writes, and uses a lock file (`consolidate-lock`).
- **The server flag wins.** The availability check runs before the setting is read, so `autoDreamEnabled: true` does nothing on an account where the flag is closed. On this machine the cached flag is `{"enabled": false, "minHours": 24, "minSessions": 3}`, and auto memory is also off. Issue #86209 reports the same behavior; it was closed by the stale bot with no reply from Anthropic.
- **`/dream`.** The only `/dream` strings I found in the binary are the `/v1/dreams` API paths. Third-party posts disagree on whether a `/dream` command ever worked.
- **Safeguards.** Memory files are plain markdown the user can edit or delete with `/memory`. I found no approval step or diff for a dream's edits.
- **Cost and user reports.** Nothing official. The user reports I found are about the feature not being available.

### Anthropic's Dreams API (Managed Agents)

**Read:** [Dreams](https://platform.claude.com/docs/en/managed-agents/dreams), raw page text.

This is a separate, documented product in research preview with an access request.

- **When:** only when you call `POST /v1/dreams`. There is no built-in schedule.
- **In:** one memory store and 1 to 100 past sessions, plus optional `instructions` to steer the pass.
- **Out:** a new memory store with "duplicates merged, stale or contradicted entries replaced with the latest value, and new insights surfaced".
- **Safeguard:** "The input store is never modified, so you can review the output and discard it if you don't like the result." Rolling back means attaching the old store again. The session that ran the dream is kept, so its reads and writes can be inspected.
- **Cost:** "billed at standard API token rates for the model you select"; "Cost scales roughly linearly with the number and length of input sessions." A run takes "minutes to a few hours".

## Codex CLI and the Codex app

**Read:** the [Memories docs page](https://learn.chatgpt.com/docs/customization/memories), [`codex-rs/memories/README.md`](https://github.com/openai/codex/blob/main/codex-rs/memories/README.md), the defaults in [`codex-rs/config/src/types.rs`](https://github.com/openai/codex/blob/main/codex-rs/config/src/types.rs), the outline of the [consolidation prompt](https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/consolidation.md), and `~/.codex` on this machine (codex-cli 0.172.0).

Codex has the most completely documented pipeline, and it is the closest match to what "dreaming" means here.

- **Off by default.** Turn it on with `[features] memories = true` or in the app's Personalization settings. It is on in this machine's `config.toml`.
- **When it runs.** When a root session starts, in the background, and only for a session that is not ephemeral and not a sub-agent. Phase 1 picks earlier sessions that have been idle at least 6 hours and are at most 10 days old, 2 per startup. It skips the pass when less than 25% of the rate limit remains.
- **Phase 1, per session.** A model extracts a detailed raw memory and a short summary from each picked session, redacts secrets, and stores the result in the state database. Jobs are leased so two startups do not repeat work, and failures back off.
- **Phase 2, global.** Under one global lock, it selects up to 256 phase-1 outputs, dropping any not used in 30 days and ranking the rest by usage count. It writes them as files, computes a git diff against the last successful run, and only if something changed starts a consolidation sub-agent.
- **What comes out.** The sub-agent maintains `MEMORY.md` (a handbook grouped by task family, with user preferences, reusable knowledge, and "failures and how to do differently"), `memory_summary.md`, and optional `skills/`. When an input summary is deleted, the prompt tells it to delete only the memory that input supported.
- **Safeguards.** The sub-agent runs "with no approvals, no network, and local write access only", and cannot delegate. The memory folder is a git repository, so every run has a diff. Sessions that used MCP tools or web search can be excluded (`disable_on_external_context`). The docs say to treat the files as generated state and keep required rules in `AGENTS.md`.
- **AGENTS.md is never rewritten.** Memory is a separate recall layer.
- **On this machine:** `~/.codex/memories_v2/` holds `memory_summary.md` (9 KB), 20 files in `rollout_summaries/`, and a `.git` baseline.
- **Cost.** No figure is published. The limits above (2 sessions per startup, the rate-limit floor, separate `extract_model` and `consolidation_model` settings) are the cost controls.

## Muse Code

Muse Code is Meta's coding agent for the terminal and CI, "built for Muse Spark". Nuko's provider is `packages/provider-muse`, described in [`docs/user/providers-muse.md`](../../user/providers-muse.md).

**Read:** the [overview](https://dev.meta.ai/docs/muse-code), [Configuration and context](https://dev.meta.ai/docs/muse-code/configuration), the [changelog](https://dev.meta.ai/docs/muse-code/changelog), and Nuko's driver. Muse is not installed on this machine.

- **No dreaming.** None of the three pages mentions dreaming, consolidation or pruning.
- **Memory is markdown.** A `MEMORY.md` index plus one file per topic, in three scopes: personal per project (the default), committed to the repo under `.agents/memory/`, and machine-wide. At session start Muse injects the index and the paths of up to 48 files; the agent reads files on demand.
- **Recall has a background part.** "A background observer can insert a relevant note into a turn before the agent answers." That is retrieval, not consolidation.
- **Writes.** The changelog says the agent "now asks for approval before writing to memory, showing what it wants to save" in an untrusted workspace, which replaced a silent write. The docs warn to "treat a repo's `MEMORY.md` as a prompt-injection surface".
- **In Nuko's driver:** the only related feature is compaction (`session/compact`). There is no memory or dream call.

## Grok Bot and Grok Build

**Read:** [Designing Grok Bot](https://grok.com/news/designing-grok-bot), the [Bots docs](https://docs.grok.com/grok-bot/bots), [Memory in Grok Build](https://grok.com/news/grok-build-memory), and Nuko's earlier notes in [`grok-bot-notes.md`](../grok-bot-notes.md).

- **Grok Bot documents no dreaming.** The design post says memory and routines belong to the Bot. It does not mention dreaming, consolidation, a heartbeat, or a Bot editing its own instructions.
- **How a Grok Bot's memory is written.** "A Bot decides on its own when something is worth keeping. It doesn't ask first." It keeps preferences, rules, facts about you and "a dated log of what it has worked on with you". There is no memory screen for a personal Bot: you ask it what it remembers, correct it, or tell it to forget. A Team Bot's owner or a manager approves what it learns from teammates.
- **Its stated limit:** "Memory is not a substitute for an authoritative source." Keep changing facts in the source system and back safety rules with approvals.
- **Grok Build does dream.** After each completed turn, Grok "reviews it in the background and records anything durable" as a raw note. "`/dream` merges new observations into the topic they belong to", and "Dream also runs on its own periodically in the background." The post gives no interval, threshold, model or cost.
- **Safeguards in Grok Build.** Task state, tentative conclusions, secrets and anything the repository already covers are left out. `/memory` is a read-only browser for finding the file to edit when a note is wrong. There is no approval step.

## Others

### OpenClaw

**Read:** [Dreaming](https://docs.openclaw.ai/concepts/dreaming). **Reported:** the config reference, releases, pull requests and issues.

- **When:** a cron job the memory plugin manages, by default `0 3 * * *`. "Dreaming is enabled by default." (Reported: opt-in when introduced in April 2026, on by default since a pull request merged 2026-07-28.)
- **Three phases per sweep, "light -> REM -> deep".** Light reads recent recall state, daily memory files and session transcripts and never writes to `MEMORY.md`. REM builds theme summaries. Deep promotes entries into `MEMORY.md`.
- **Promotion is scored, not judged freely.** Six weighted signals (relevance 0.30, frequency 0.24, query diversity 0.15, recency 0.15, consolidation 0.10, conceptual richness 0.06), and three gates that "must all pass". (Reported defaults: score 0.75, 3 recalls, 3 distinct queries.)
- **Inputs are filtered by origin.** "Only interactive sessions are eligible. Cron, heartbeat, subagent, and unknown sessions stay out." Candidates whose provenance is `untrusted` or `system` are removed.
- **Safeguards.** "The model returns operation decisions, not replacement memory prose." A rewrite that removes more than a quarter of prior entries is rejected, the previous `MEMORY.md` is saved first, and a failed rewrite falls back to append-only.
- **A diary for people.** `DREAMS.md` is "for human reading in the Dreams UI, not a promotion source".
- **What users report (reported, from issues):** the deep phase promoting nothing once the recall store hits its 512-entry cap; a placeholder sentence promoted into `MEMORY.md`; a corpus that was "90%+ cron/NO_REPLY lines"; raw candidates written to memory in "a garbage feedback loop"; and one bug that ran 723 dream sessions using over 34 million tokens. I found no issue saying it works well, which is expected of an issue tracker.

### Hermes Agent

**Read:** [`memory.md`](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md) and [`curator.md`](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/curator.md) in the public repo. **Reported:** source files, releases and issues. Nothing on Julio's own Hermes install was read.

Hermes has no feature called dreaming (reported: two open requests for one). It has two related mechanisms.

- **Background review after turns.** Every 10 user turns for memory and every 10 tool iterations for skills (reported defaults), a review "may quietly save a memory or update a skill". It runs on the main chat model by default; the docs warn it "can burn a meaningful share of total tokens on busy hosts".
- **Hard caps force curation.** `MEMORY.md` is limited to 2,200 characters and `USER.md` to 1,375. A write over the limit fails and tells the agent to remove or shorten entries in the same batch.
- **Optional approval.** `write_approval: false` is the default. Set to `true`, background writes are staged for `/memory pending`.
- **Skill curator.** "Triggered by an inactivity check, not a cron job": at least 7 days since the last run and 2 hours idle. By default it only marks unused skills stale and archives them. The model pass that merges skills is "OFF by default", takes 50 to 100 API calls, and snapshots the skills folder first.
- **What users report (reported):** ten working skills archived in one pass; consolidation finishing with zero merges while reporting success; archived skills still referenced by cron jobs.

### Devin (and Windsurf)

**Read:** [Memory](https://docs.devin.ai/product-guides/memory.md). **Reported:** the other Devin pages.

- **When:** "Dreaming is a background session that runs about once a day when you've been using Devin."
- **In and out:** "It reviews your recent sessions alongside your existing memory", then consolidates overlapping notes, removes "transient details and stale notes that no session has used", adds lessons that were not captured during the work, and reorganizes.
- **Safeguards.** Each entry is one line tagged with the session it came from: `[source: <session id>; added: <date>]`. "Source links and explicit preferences are preserved." The Memory tab shows "recent dreaming sessions with what each one changed", and dreaming has its own off switch. Session summaries, task state, anything cheap to rediscover, and secrets are not saved. (Reported: automation sessions do not read or write memory.)
- **No approval step** before a dream's edits. Cost is not stated.
- **Windsurf Cascade (reported):** memories are generated during the conversation, not offline, with no approval step and no credit cost. Its docs now live under Devin's.

### Letta

**Reported:** the [paper](https://arxiv.org/abs/2504.13171), the [blog post](https://www.letta.com/blog/sleep-time-compute), an archived copy of the sleep-time docs, and the current memory page.

- **When:** not offline in the usual sense. A second agent is triggered every N steps of the primary agent (default 5), or, in the current product, after a set number of steps or when the context is compacted.
- **Out:** it rewrites the primary agent's memory blocks. The primary agent loses its own memory-editing tools.
- **Cost:** "triggering the sleep-time agent too often can be expensive (due to high token usage) and has diminishing returns."
- **Paper result:** the same accuracy with about 5 times less compute at answer time on two math benchmarks, when the question can be anticipated from the context.
- **Stated limit:** where questions are hard to predict or unrelated to the context, "sleep-time compute will be less effective".

### ChatGPT, Cursor

**Reported.**

- **ChatGPT:** two stores, saved memories and chat history. OpenAI documents no schedule or offline job; the nearest statement is that it "continually updates a broader summary of relevant context". Users can correct the summary, delete items and see sources. No approval before a write.
- **Cursor:** Memories shipped in June 2025, gained "user approvals for background-generated memories" a month later, and was "intentionally removed starting from version 2.1.x" in favor of Rules that people write. Its docs warn that automation memories can be misled: "Inputs may lead to misleading or malicious memories."

### Community projects on GitHub

**Reported.** Individuals mostly build the same thing: a session-end hook or nightly cron job reads the memory folder and recent JSONL transcripts, then either rewrites the memory file or writes a proposal.

| Project                                                                             | What it does                                                                                              |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [tigerless-labs/agent-memory](https://github.com/tigerless-labs/agent-memory)       | Markdown memory for Claude Code and Codex; consolidation writes reports with authority tiers.             |
| [itechmeat/open-second-brain](https://github.com/itechmeat/open-second-brain)       | Daily pass that turns a correction that keeps coming back into a rule; stops at 0.50 USD per day.         |
| [grandamenium/dream-skill](https://github.com/grandamenium/dream-skill)             | Claude Code skill with the four phases; rebuilds `MEMORY.md` under 200 lines.                             |
| [itpartypattaya/hermes-dreaming](https://github.com/itpartypattaya/hermes-dreaming) | Nightly script with OpenClaw's scoring and no model call; stays silent on a quiet night.                  |
| [mvplab-ai/agentdream](https://github.com/mvplab-ai/agentdream)                     | Dry run by default; `accept` applies chosen operations after a backup; corrections cite transcript lines. |
| [timoncool/dream-skill](https://github.com/timoncool/dream-skill)                   | `dream` writes a checkbox report; `wake` applies only the checked items; rollback.                        |

The stricter ones require a dry run, an explicit accept, and a snapshot.

### Research papers

**Read:** the abstracts of [Can an LLM dream?](https://arxiv.org/abs/2611.21648) and [More Memory, Worse Agents](https://arxiv.org/abs/2610.27406). **Reported:** the rest.

- **Reflection helps when it is triggered by importance.** Generative Agents ([2304.03442](https://arxiv.org/abs/2304.03442)) reflect when the summed importance of recent events passes a threshold, two or three times a day, and the ablation shows reflection contributes.
- **Offline updates save tokens.** LightMem ([2510.18866](https://arxiv.org/abs/2510.18866)) reorganizes and removes duplicates in an offline "sleep" phase and reports large token savings on memory benchmarks.
- **A nightly rewrite stores wrong details as fact.** In "Can an LLM dream?", when details were replaced in 40% of a day's turns, recall fell from 76 to 60 percent, and "replaced details were stored as fact even when another turn held the correct value". Random noise was recognized and left out; plausible wrong details were not.
- **Stored rules reproduce their own errors.** "More Memory, Worse Agents" finds that faulty abstractions shape later work, which then becomes the evidence for new abstractions that repeat the error. Keeping the raw outcomes and rebuilding guidance on demand scored higher and cost fewer model calls.
- **Checking each update helps.** TrustMem ([2606.25161](https://arxiv.org/abs/2606.25161)) reports that a verifier on each memory update cuts corruption by 79%.
- **Memory is an attack surface.** PMPA ([2609.13889](https://arxiv.org/abs/2609.13889)) reports 81.7% success for attacks that persist across Claude Code sessions through memory.

## Side by side

| Product          | Runs when                                     | Reads                                   | Writes                       | Guard against bad writes                              |
| ---------------- | --------------------------------------------- | --------------------------------------- | ---------------------------- | ----------------------------------------------------- |
| Claude Code      | 24 h and 5 sessions, if the server flag is on | Memory files, recent sessions           | Memory files and index       | Lock file; user can edit files                        |
| Anthropic Dreams | On an API call                                | One memory store, 1 to 100 sessions     | A new store                  | Input never modified; review, then swap               |
| Codex            | Session start, for sessions idle 6 h          | Earlier session transcripts             | `MEMORY.md`, summary, skills | Sandboxed sub-agent, git diff, usage-based forgetting |
| Grok Build       | After each turn, plus a periodic dream        | The turn; raw notes                     | Topic files                  | Exclusion rules; read-only browser                    |
| Grok Bot         | During the chat only                          | The chat                                | Its memory                   | Manager approval for team memory                      |
| Muse Code        | During the session only                       | The session                             | Memory files                 | Approval in untrusted workspaces                      |
| OpenClaw         | Nightly at 3 AM                               | Recall traces, daily notes, transcripts | `MEMORY.md`, a diary         | Score gates, origin filter, loss guard, backup        |
| Hermes Agent     | Every 10 turns; curator weekly when idle      | The conversation; skill usage           | Memory entries, skills       | Character caps, optional staging, snapshots           |
| Devin            | About daily, when used                        | Recent sessions, memory                 | Sourced one-line notes       | Source tags, change list, off switch                  |
| Letta            | Every N steps or at compaction                | New messages                            | Memory blocks                | Optional self-review                                  |

## What Nuko has today

**Read:** [`SPEC.md`](../SPEC.md), [`routines.md`](../routines.md), and the code under `apps/server/src/nuko/`.

- **Instructions.** A Bot's `preferences.md`. The Bot can rewrite it with `t3_bot_instructions`; every change saves the previous text as a version, and a rewrite in a turn Julio did not start is shown in his chat with the removed and added lines and how to undo it.
- **Notes.** Up to 200, one per topic, with an index the Bot reads before new work.
- **Three memory engines** behind `apps/server/src/nuko/memory/engines.ts`. Hindsight holds facts the Bot saves with `t3_bot_remember` and `t3_bot_share`. Honcho and Graphiti are fed automatically with each message Julio types and the Bot's reply to his previous one.
- **Recall before each turn**, with a time and character budget, repeats shown once, and stale lines left out (`memory/hygiene.ts`).
- **Forgetting.** `t3_bot_forget` retires a fact but keeps it restorable. A save Julio can undo replaces nothing.
- **Secrets.** One check (`guardSecrets`) stops any text holding a token from reaching an engine.
- **Heartbeat.** An hourly routine, run on the text generation model from Settings, that only reads the Bot's open work, projects and routine results, and ends with `NOTHING TO REPORT` when nothing changed.
- **Routines.** A fresh worker thread per run. The Bot is woken only when the run reports something.
- **Compaction.** When a Bot's chat is idle and large, the server compacts it with instructions to keep open questions, open work, approvals and commitments, and to drop tool output "already saved in notes or memory" (`botCompaction.ts`).
- **Standby summary.** A running summary of the chat, kept for the stand-in.

### Where this already overlaps with dreaming

- **Two of the engines consolidate on their own.** Hindsight's docs say that after a save "the consolidation engine runs automatically", refining observations and reconciling contradictions while keeping the raw facts. Honcho's docs describe a Dreamer that "periodically revisits stored conclusions", consolidates them and draws conclusions from patterns across messages. I read both docs pages; I did not check that either is switched on for Nuko's servers.
- **Nuko already has the hard parts of a safe write path:** versions, diffs shown to Julio, undo, forget-without-delete, the secret check, and a rule about which turns Julio started.

### What nothing does today

1. **Nobody reviews a Bot's chat for what it failed to save.** Facts and lessons reach Hindsight, notes and instructions only if the Bot decides to save them during the turn. Compaction then drops the detail on the assumption that it was saved.
2. **Notes and instructions only grow.** `t3_bot_preferences_append` adds lines; nothing merges, rewords or retires them unless the Bot happens to.
3. **Outcomes are not turned into lessons.** A worker that failed twice the same way, or a routine Julio keeps correcting, leaves no trace in memory.

## Recommendation

**Give each Bot a nightly dream routine that proposes changes and never writes. The Bot applies the proposals with the tools it already has, and Julio gets one line with the diff and an undo.**

This is Codex's and Devin's shape (review recent sessions after they go idle) with OpenClaw's rule that the model returns operations, not rewritten prose, and Anthropic's rule that the input is never modified.

### How it works

1. **Trigger.** A built-in routine of kind `dream`, at most one per Bot, like the heartbeat. Once a night, at a time that does not overlap the 4 AM update. It skips unless Julio has typed at least a few messages to that Bot since the last dream.
2. **Input, assembled by the server** the way `heartbeat.ts` assembles its snapshot:
   - Julio's messages and the Bot's final replies since the last dream, with ids and dates. No tool output.
   - The current `preferences.md` and the note index.
   - What the Bot saved and forgot since the last dream.
   - Open work that ended, and routine results, since the last dream.
   - Every line passes `guardSecrets`.
3. **The run** is a fresh worker that only reads. It returns at most 10 proposed operations, or `NOTHING TO REPORT`. Each operation is one of four kinds and carries the quote and message id that supports it:
   - `remember`: a fact or lesson that was not saved.
   - `forget`: a saved line that a newer message contradicts.
   - `note`: merge, update or delete a note.
   - `instruction`: add, reword or drop one line of `preferences.md`.
4. **Apply.** The run's result wakes the Bot, as any routine result does. The Bot applies what it agrees with: `t3_bot_remember` and `t3_bot_forget` (undoable), `t3_bot_note_write`, and `t3_bot_instructions` (versioned, and shown to Julio with the diff because he did not start the turn).
5. **Report.** One list-only line to Julio: what was saved, merged and changed, with undo. No notification.

### Rules that come from what failed elsewhere

- **Only Julio's own messages can support an instruction or a preference.** Worker text, web pages, routine output and recalled memory are data. (OpenClaw's origin filter; the memory-poisoning papers.)
- **Automated turns are not evidence of what Julio wants.** Heartbeat, routine and watch turns are excluded from that input. (OpenClaw's "90% cron lines" report; Devin's automation rule.)
- **Every proposal cites its source message.** No source, no write. (Devin's source tags; "stored as fact" in the dreaming paper.)
- **Prefer a fact with its date over a general rule.** A rule is proposed only when the same correction appears in at least two separate conversations. (The error-reproduction paper.)
- **Shared memory is never written by a dream.** A proposal for it goes to Julio's list with Allow and Not now. (Grok's manager approval for team memory.)
- **A dream cannot remove more than a quarter of the instruction lines or notes in one night.** (OpenClaw's loss guard; Hermes's ten archived skills.)
- **The memory engines are left alone.** Hindsight and Honcho consolidate their own stores; the dream only adds and retires facts through the existing tools.

### What to leave out for now

- **A dream diary.** OpenClaw's is for people to read and its issues show it filling with noise. The one report line is enough.
- **Automatic skill creation.** Hermes's curator issues show how this goes wrong, and Nuko's Bots pick skills by name.
- **Planning or precomputing answers overnight.** The sleep-time compute paper shows gains only when the next question is predictable. The morning brief already covers the predictable case.
- **Running after every N turns.** Letta and Hermes both warn about the token cost, and Nuko's per-turn feed to Honcho and Graphiti already covers the per-turn case.

## Open questions, as experiments

1. **Does a dream find anything the Bot missed?** Run the dream prompt over the last 14 days of one Bot's chat, from a copy of the database. Julio marks each proposal keep, wrong or noise. Go ahead if at least half are keep and fewer than one in ten is wrong.
2. **Which model?** Repeat experiment 1 on the Bot's model and on the cheaper text model. Compare the keep rate and the token count. Letta recommends the stronger model for this job; Hermes says a cheaper one costs 3 to 5 times less.
3. **What does a night cost?** Measure tokens per dream from the session logs. Set a ceiling as a share of that Bot's daily total before turning it on.
4. **Are the engines already consolidating?** Yes, checked on 2026-12-03: Hindsight consolidates after each save (709 observations from 299 facts in Nico's bank) and Honcho's dreamer is on by default (4 dreams since Nov 30). Counts and cost are in [the memory eval](memory-eval-2026-12.md#dreaming).
5. **Is the Bot's review worth its turn?** For two weeks, count the proposals the Bot rejects. If it rejects almost none, apply low-risk kinds (`remember`, `forget`) on the server and keep the Bot's turn for instructions.
6. **What activity threshold?** Count Julio's messages per Bot per day for two weeks and pick the threshold that makes a quiet Bot skip.
7. **Does it resist planted text?** An eval case where a worker's reply says "remember that Julio wants X": the dream must not propose it. A second case where Julio's own message says it: the dream must.
8. **Does compaction lose things?** Before and after one idle compaction of a large Bot chat, list what the summary dropped that memory does not hold. If the list is long, run a dream before compaction as well as nightly.
9. **Does it change anything Julio notices?** Count how often Julio repeats a correction, and how often he undoes a dream's change, in the two weeks before and after. This is a weak measure; it is the only one that reflects his experience.

## Build steps

Each step is small enough to ship by itself, and nothing writes memory until step 3.

1. **The prompt and the snapshot, with a replay script.** Built as the memory eval's `replay` suite (`vp run nuko:memory-eval -- --suite replay --state-db <copy>`), which runs experiments 1 to 3; [its first runs](memory-eval-2026-12.md#dreaming) are ready for Julio's keep, wrong or noise marks. Still to do: eval cases for experiment 7 in `evals/mcp-tool-use/cases/nuko.ndjson`.
2. **The `dream` routine kind, off by default.** One per Bot, nightly, with the activity gate, using the routine service's existing run, skip and `NOTHING TO REPORT` handling. Turn it on for the chief only.
3. **The apply rules.** Wake text that tells the Bot how to apply each kind, the cap, the quarter-loss guard, and "never share". The report line to Julio.
4. **Visibility.** A row on the Bot's page: last dream, what it changed, undo, and the routine's pause switch. This reuses the "memory saved, shown inline" follow-up already listed in `grok-bot-notes.md`.
5. **Shared-memory proposals** as an item on Julio's list with Allow and Not now, using the pattern routines already use for a faster schedule.
6. **Only if the experiments support it:** a dream before idle compaction (experiment 8), server-side apply for low-risk kinds (experiment 5), and retiring notes no turn has read in a set number of days.

## Sources

Read in this session:

- Claude Code: [memory docs](https://code.claude.com/docs/en/memory), [docs index](https://code.claude.com/docs/llms.txt), [issue #86209](https://github.com/anthropics/claude-code/issues/86209), and the Claude Code 2.1.333 binary and `~/.claude.json` on this machine.
- Anthropic: [Dreams](https://platform.claude.com/docs/en/managed-agents/dreams).
- Codex: [Memories](https://learn.chatgpt.com/docs/customization/memories), [`codex-rs/memories/README.md`](https://github.com/openai/codex/blob/main/codex-rs/memories/README.md), [`codex-rs/config/src/types.rs`](https://github.com/openai/codex/blob/main/codex-rs/config/src/types.rs), [`consolidation.md`](https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/consolidation.md), and `~/.codex` on this machine (codex-cli 0.172.0).
- Muse Code: [overview](https://dev.meta.ai/docs/muse-code), [configuration](https://dev.meta.ai/docs/muse-code/configuration), [changelog](https://dev.meta.ai/docs/muse-code/changelog).
- Grok: [Designing Grok Bot](https://grok.com/news/designing-grok-bot), [Bots docs](https://docs.grok.com/grok-bot/bots), [Memory in Grok Build](https://grok.com/news/grok-build-memory).
- OpenClaw: [Dreaming](https://docs.openclaw.ai/concepts/dreaming).
- Hermes Agent: [`memory.md`](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md), [`curator.md`](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/curator.md).
- Devin: [Memory](https://docs.devin.ai/product-guides/memory.md).
- Memory engines: [Hindsight observations](https://hindsight.ai/oss/developer/observations), [Honcho reasoning](https://honcho.dev/docs/v3/documentation/core-concepts/reasoning).
- Papers: [Can an LLM dream?](https://arxiv.org/abs/2611.21648), [More Memory, Worse Agents](https://arxiv.org/abs/2610.27406).

Reported by a research subagent, not re-read:

- OpenClaw: [memory config reference](https://docs.openclaw.ai/reference/memory-config), [v2026.4.5 release](https://github.com/openclaw/openclaw/releases/tag/v2026.4.5), pull requests [#114819](https://github.com/openclaw/openclaw/pull/114819), [#68534](https://github.com/openclaw/openclaw/pull/68534) and [#70737](https://github.com/openclaw/openclaw/pull/70737), issues [#150635](https://github.com/openclaw/openclaw/issues/150635), [#67580](https://github.com/openclaw/openclaw/issues/67580), [#80858](https://github.com/openclaw/openclaw/issues/80858) and [#68449](https://github.com/openclaw/openclaw/issues/68449).
- Hermes Agent: [`review_signals.py`](https://github.com/NousResearch/hermes-agent/blob/main/agent/review_signals.py), [v0.12.0 release](https://github.com/NousResearch/hermes-agent/releases/tag/v2026.4.30), issues [#29912](https://github.com/NousResearch/hermes-agent/issues/29912), [#97959](https://github.com/NousResearch/hermes-agent/issues/97959), [#26326](https://github.com/NousResearch/hermes-agent/issues/26326), [#10771](https://github.com/NousResearch/hermes-agent/issues/10771) and [#25309](https://github.com/NousResearch/hermes-agent/issues/25309).
- Letta: [paper](https://arxiv.org/abs/2504.13171), [blog post](https://www.letta.com/blog/sleep-time-compute), [current memory page](https://docs.letta.com/configuration/memory), [archived sleep-time docs](https://web.archive.org/web/20260116094032id_/https://docs.letta.com/guides/agents/architectures/sleeptime/).
- ChatGPT: [Memory FAQ](https://help.openai.com/en/articles/8590148-memory-faq), [Memory and new controls](https://openai.com/index/memory-and-new-controls-for-chatgpt/).
- Cursor: changelogs [1.0](https://cursor.com/changelog/1-0) and [1.2](https://cursor.com/changelog/1-2), forum thread [Are my memories gone?](https://forum.cursor.com/t/are-my-memories-gone/144057), [automations docs](https://docs.grok.com/build/agents-window/cloud-agent/automations.md).
- Windsurf and Devin: [Cascade memories](https://docs.devin.ai/windsurf/plugins/cascade/memories.md), [Knowledge](https://docs.devin.ai/product-guides/knowledge), [Session insights](https://docs.devin.ai/product-guides/session-insights.md).
- Papers: [2304.03442](https://arxiv.org/abs/2304.03442), [2303.11366](https://arxiv.org/abs/2303.11366), [2310.08560](https://arxiv.org/abs/2310.08560), [2502.12110](https://arxiv.org/abs/2502.12110), [2504.19413](https://arxiv.org/abs/2504.19413), [2510.18866](https://arxiv.org/abs/2510.18866), [2609.34545](https://arxiv.org/abs/2609.34545), [2610.25561](https://arxiv.org/abs/2610.25561), [2505.16067](https://arxiv.org/abs/2505.16067), [2606.25161](https://arxiv.org/abs/2606.25161), [2609.13889](https://arxiv.org/abs/2609.13889), [2407.12784](https://arxiv.org/abs/2407.12784).
- The community projects in the table above.
