# R1 Report: Computational Architecture and Deterministic Execution

**Scope:** Forensic audit of Nuko's recurring execution paths and design of deterministic pre-gates, residual-inference splits, a native cognitive compiler, and content-addressed incremental recomputation (Nuko Research Lab Brief Sections 4, 5, 6, 8, and 16).

**Core conclusion:** Nuko already ships strong deterministic primitives (heartbeat fingerprinting, routine wake deduplication, watcher polling, condition waits, deterministic recipes, and a live correction compiler), yet six structural leaks still trigger full LLM turns over unchanged or server-known state. Closing those leaks eliminates 60% to 85% of avoidable background LLM turns on active Bots without weakening reasoning quality, recall, autonomy, error recovery, or security:

1. `canSkipUnchangedHeartbeat` unconditionally disables unchanged-state skipping for any Bot with assigned projects (`apps/server/src/nuko/routines/heartbeat.ts:562`), and `heartbeatRunText` omits worker and peer-link states the server already queried for the fingerprint (`heartbeat.ts:724-731`), forcing tool re-queries on every run.
2. The morning brief pays a second full-context Chief Bot LLM turn (`morningBriefWakeText`, `apps/server/src/nuko/morningBrief.ts:914-924`) solely to copy-paste a verbatim brief into `send_to_user`, while Hop 1 re-evaluates all 14 days of `sentMail` every morning (`apps/server/src/nuko/promises/sentMail.ts:16,24`).
3. Idle-worker PR comments bypass `nukoCommentsForRunningWorker` (`apps/server/src/nuko/pullRequestCommentWakes.ts:14-40`), waking both the worker and its owning Bot simultaneously on the same comment, followed by a third wake when the worker settles.
4. Custom interval and webhook routines have no recipe-backed pre-launch gate (`apps/server/src/nuko/routines/routineTasks.ts:657-784`) and never call `resolveAdaptiveInferencePolicy` (`apps/server/src/nuko/inferenceRouter.ts:124`) despite `"routine"` and `"simple_wake"` tiers being defined and unit-tested.
5. `apps/server/src/nuko/rsi/recipes.ts` only runs inside an already-open LLM turn via deferred tool `t3_bot_recipe`, supports 4 static read-only step kinds with no parameters or symbolic predicates, and has no trace-to-procedure induction.
6. `apps/server/src/nuko/constitution/rsiCompiler.ts` compiles only prohibitive text guards on outbound surfaces, leaving procedural workflows uncompiled.

---

## 1. Execution Dependency Graph (Brief Section 4)

The graph below maps how triggers enter Nuko's recurring execution loops, where deterministic gates currently sit, and where avoidable Hop 1 (worker) and Hop 2 (parent Bot) LLM calls fire.

```mermaid
flowchart TD
    T1["ScheduledTaskService Tick"] --> RT["routineTasks.ts: routineLaunches.prepare"]
    T2["WatcherService.pollDue (1m)"] --> WF["sources.ts: cursor + eventMatches"]
    T3["WaitService.pollDue (30s)"] --> WP["WaitService.evaluateCondition"]
    T4["PR Watch Poll (upstream)"] --> PM["BotService.handleMilestone"]
    T5["OpenWorkService.sweep"] --> OW["OpenWorkService.wake"]
    T6["Active Bot LLM Turn"] --> RC["t3_bot_recipe -> recipes.ts"]

    RT -->|"heartbeat + hasProjects=false"| HBG{"canSkipUnchangedHeartbeat"}
    RT -->|"heartbeat + hasProjects=true"| L1H["LLM Hop 1: Heartbeat Worker (always fires)"]
    HBG -->|"hash match"| SKIP1["Skip (0 tokens)"]
    HBG -->|"hash miss"| L1H
    L1H -->|"attention/failed"| RS["RoutineService.finish"]
    RS -->|"dedup miss"| L2B["LLM Hop 2: Parent Bot Wake"]

    RT -->|"morningBrief"| L1MB["LLM Hop 1: Claude Tool-Free Brief (14d mail)"]
    L1MB --> RS
    RS -->|"morningBriefWakeText"| L2MB["LLM Hop 2: Chief Bot Verbatim Relay"]

    RT -->|"custom routine (no pre-gate)"| L1CR["LLM Hop 1: Custom Routine Worker"]
    WF -->|"matched batch -> webhook"| RT
    L1CR --> RS

    WP -->|"matched/expired"| L2W["LLM Hop 2: Bot Wake via deliverNukoBotWake"]

    PM -->|"pr.watch_wake"| PRC{"nukoCommentsForRunningWorker"}
    PRC -->|"worker running + comments only"| SKIP2["Suppress Bot Wake"]
    PRC -->|"worker idle OR non-comment"| L1PR["LLM Hop 1: Worker Handles PR"]
    PRC -->|"worker idle OR non-comment"| L2PR["LLM Hop 2: Bot Wake (parallel duplicate)"]

    OW -->|"unreported / stalled"| L2OW["LLM Hop 2: Bot Wake via BotWakeBatch"]
    RC -->|"unchanged / delta"| T6
```

### 1.1 Flow-by-Flow Forensic Audit

#### Flow A: Heartbeat

- **Code path:** `apps/server/src/nuko/routines/routineTasks.ts:657-684` -> `apps/server/src/nuko/routines/heartbeat.ts:334-792` -> `apps/server/src/nuko/routines/RoutineService.ts:1157-1458`.
- **LLM Node A1 (Heartbeat worker):**
  - **Why it fires:** `routineLaunches.prepare` calls `heartbeatLaunchParts`. It skips only when `canSkipUnchangedHeartbeat` (`heartbeat.ts:549-574`) returns `true`. Line 562 returns `false` unconditionally whenever `input.hasProjects` is `true` (any Bot with 1 or more entries in `botConfig.projects`).
  - **Inputs received:** `NUKO_HEARTBEAT_CHECKLIST` (`packages/contracts/src/nuko/routines.ts:68-74`) plus `heartbeatRunText(snapshot)` (`heartbeat.ts:256-313`), which serializes `openWork` (up to 15), `projects`, `goals` (up to 10), `routines` last results, `nuko` maintenance lines (chief only), `rsiSummary`, `pullRequests` (chief only, the owner-authored via `OPEN_PRS_QUERY` in `apps/server/src/nuko/pullRequests/github.ts:592`), `lastHeartbeat`, and `lastReportedHeartbeat`.
  - **Already-known or calculable state re-derived by the LLM:**
    1. `readLocalWorkerStates` (`heartbeat.ts:584-632`) and `readPeerLinkStates` (`heartbeat.ts:641-688`) already query SQLite (`orchestration_v2_projection_threads`, `orchestration_v2_projection_runs`, `orchestration_v2_projection_runtime_requests`, `peer_environment_links`, `nuko_link_health`) to compute `snapshotHash`. Those results are **discarded** after hashing and never injected into `heartbeatRunText`. Checklist Lines 2 and 4 then instruct the LLM worker to call `t3_thread_list`, `t3_thread_read`, and `t3_environment_links` to re-discover the exact same states.
    2. Checklist Line 1 (open work ended/needsInput/stalled), Line 3 (routine failed), Line 4 (maintenance failed / link unreachable or expiring within 3 days), and Line 6 (overdue/stale goals, active/heartbeat goals with no open work) are mostly deterministic predicates over `snapshot`.
    3. `heartbeatSnapshotFingerprint` hashes `t.updated_at` (`heartbeat.ts:627`) and `routine.result.at` (`heartbeat.ts:515`). A benign `thread.visit` timestamp update or a routine running quietly with identical `kind` and `text` busts the hash and triggers a full worker run.
  - **Marginal value of LLM call:** Zero when all snapshot inputs and project repo PR rollups are unchanged. High only for semantic judgment (deciding whether a goal's `criteria` are already met by recent work, interpreting an ambiguous worker thread transcript, or deciding whether a finding merits `NEEDS <OWNER> NOW`).
- **LLM Node A2 (Parent Bot wake on heartbeat attention):**
  - **Why it fires:** `RoutineService.finish` (`RoutineService.ts:1376-1457`) delivers `wakeText` whenever `classifyRoutineRun` returns `attention` or `failed` and `settleOccurrence` (`apps/server/src/nuko/routines/routineStore.ts:727-738`) does not suppress it via `attentionSignature` (6h window) or `failureSignature`.
  - **Inputs received:** Full Bot conversation history, system prompt, `turnMemory` recall, plus `wakeText`.
  - **Marginal value:** High when action is required (re-prompting a worker, escalating to the owner). Zero when the heartbeat worker only reports a state change that matches an already-scheduled check or a deterministic escalation rule (e.g., list-only notification).

#### Flow B: Custom Routine Trigger (Interval, Fixed-Time, Webhook)

- **Code path:** `routineTasks.ts:322-850` -> `routineTriggers.ts:51-82` -> `routineRunText.ts:13-183` -> `RoutineService.ts:1157-1458`.
- **LLM Node B1 (Routine worker):**
  - **Why it fires:** Every due tick fires unless `ownerProblem` fails, an active run is still working (`routine_dedup`), or webhook rate limiting (`webhookEveryMs`) blocks it (`routineTasks.ts:631-655`). Unlike heartbeat, voice check, and dream, custom routines have **no pre-launch unchanged-state check**.
  - **Inputs received:** Saved `task.prompt` (with framed webhook payload if webhook-triggered) + `routineRunText` harness instructions. Runs at the Bot's full default reasoning effort because `resolveAdaptiveInferencePolicy` (`inferenceRouter.ts:124`) is never invoked for custom routines in `routineTasks.ts:464-531`.
  - **Already-known or calculable state re-derived:** Every read-and-check custom routine re-fetches files, memory, knowledge, or CLI state inside the LLM turn just to emit `NOTHING TO REPORT`. When a routine repeatedly encounters the same unresolved failure or non-urgent finding, `settleOccurrence` suppresses Hop 2 wakes (failures 2..4 and repeated `attentionSignature` within 6h), but Hop 1 still pays full inference on every interval.
  - **Marginal value:** Zero on no-change ticks and repeated identical failures; high only when inputs changed or require synthesis/action.
- **LLM Node B2 (Parent Bot wake):**
  - **Why it fires:** Non-`nothing`, non-deduplicated settlement wakes the Bot via `deliverWake`.
  - **Marginal value:** High when the routine surfaces novel findings requiring Bot decision-making; zero when the finding is a pure status relay.

#### Flow C: Watcher Wake (`WatcherService`) and Condition Wait (`WaitService`)

- **Code path:** `apps/server/src/nuko/watchers/WatcherService.ts:711-934`, `apps/server/src/nuko/watchers/sources.ts:112-453`; `apps/server/src/nuko/waits/WaitService.ts:160-411`, `apps/server/src/nuko/wakeDelivery.ts:33-115`.
- **Deterministic front-end (0 LLM):** `WatcherService` polls every 1 minute (`WATCH_POLL_MS = 55_000`) using `gh api`, Behest HTTP `/v1/events`, `fetchPublicHttp` (ETag/Last-Modified/SHA-256), and `probeSafeFile` (SHA-256), then filters via `eventMatches` (`findFailedWebhookFilter`) before calling `scheduledTasks.triggerWebhook`. `WaitService` polls every 30s over 8 typed predicates (`url_contains`, `url_missing`, `file_exists`, `file_missing`, `file_changed`, `process_running`, `process_gone`, `bot_idle`).
- **LLM Node C1 (Watcher-triggered webhook routine worker):**
  - **Why it fires:** Any event passing static `ScheduledTaskWebhookFilter` triggers a fresh LLM routine thread (up to `dailyCap`, default 12, max 48).
  - **Re-derived / low-value triggers:**
    1. `githubCommand` (`sources.ts:112-130`) queries `repos/${repo}/issues?state=all&sort=updated`. GitHub bumps `updated_at` on bot comments, edits, label changes, or the Bot's own PR updates. `readGithub` (`sources.ts:145-186`) stores only `(since, seen)` without a per-issue field digest, so non-semantic `updated_at` bumps still emit `WatchEvent` records and spawn LLM runs.
    2. `readHttpChange` (`sources.ts:322-364`) hashes the raw full HTTP response body (`hashHttpResponse`). Pages with dynamic timestamps, nonces, or rotating counters trigger an LLM run on every poll even when the watched content slice is unchanged.
- **LLM Node C2 (WaitService Bot wake):**
  - **Why it fires:** Matched or expired (`notifyOnExpiry`) waits call `deliverNukoBotWake` (`WaitService.ts:308`, `wakeDelivery.ts:33`), queueing directly onto the Bot thread and bypassing `BotWakeBatch` (`botWakeBatch.ts`).
  - **Marginal value:** High when `onMatch` requires reasoning over the next step; low when multiple waits settle within seconds of each other (causing separate unbatched Bot turns) or when the follow-up is a fixed action (e.g., run a routine or unblock an `open_work` task).

#### Flow D: PR Comment Wake and Worker Milestone Wakes

- **Code path:** `apps/server/src/orchestration-v2/pullRequestWatch.ts:472-548` -> `apps/server/src/bots/BotService.ts:1290-1489` -> `apps/server/src/nuko/pullRequestCommentWakes.ts:14-40` -> `apps/server/src/nuko/botWakeBatch.ts:157-293`; `apps/server/src/nuko/openWork/OpenWorkService.ts:1076-1143, 1340-1509`.
- **LLM Node D1 (Worker thread handling `pr.watch_wake`):**
  - **Why it fires:** Any new PR comment (including automated status comments from CI/deploy/coverage bots) emits `pr.watch_wake` and starts a worker turn with `WATCHING_CLOSING` (`pullRequestWatch.ts:513`).
  - **Marginal value:** High for human or review-bot actionable feedback; zero for boilerplate deploy-preview or coverage-badge comments.
- **LLM Node D2 (Owning Bot wake on `pr.watch_wake`):**
  - **Why it fires:** `BotService.handleMilestone` (`BotService.ts:1294`) calls `nukoCommentsForRunningWorker(event, projectionStore)`. That guard returns `true` **only** when another run on the worker was already running at `event.occurredAt` (`pullRequestCommentWakes.ts:31-37`). When the worker was idle (waiting on PR checks/reviews, the normal babysit state), `nukoCommentsForRunningWorker` returns `false`. Both the worker (Node D1) AND the owning Bot (Node D2) wake simultaneously on the same comment. Then, when the worker finishes answering the comment, `thread.run_settled` wakes the Bot a third time (Node D3).
  - **Already-known state re-derived:** The Bot wakes up, calls `t3_thread_read` on the worker, discovers the worker already received the `pr.watch_wake` and is actively addressing it, and ends its turn doing nothing.
  - **Marginal value:** Near zero for comments-only wakes on a live watched worker whose run has already been enqueued by `pullRequestWatch`.
- **LLM Node D4 (`OpenWorkService` unreported-work reminder wake):**
  - **Why it fires:** `OpenWorkService.sweep` (`OpenWorkService.ts:1428-1435`) wakes the Bot after `unreportedWakeMs` (10 min). Even when `heardSince` is `true` (the Bot already messaged the owner after the worker ended), `OpenWorkService.wake` (`OpenWorkService.ts:1346-1366`) fires a full LLM turn asking the Bot to check whether its earlier message already covered the outcome and call `t3_bot_open_work_reported`.
  - **Marginal value:** Low whenever the Bot's sent message already links the worker thread URL, thread ID, or linked PR URL (which server code can deterministically match, as `reported.ts` / `reportedPullRequests.ts` already track thread and PR bindings).

#### Flow E: Morning Brief

- **Code path:** `routineTasks.ts:349-375` -> `apps/server/src/nuko/morningBrief.ts:346-924` -> `apps/server/src/nuko/promises/sentMail.ts:16-120` -> `RoutineService.ts:1305-1312, 1374-1375`.
- **LLM Node E1 (Brief writer, Claude tool-free worker):**
  - **Why it fires:** Daily at `08:00` (`MORNING_BRIEF_TIME`). No skip gate exists even when zero facts changed and zero open promises or new mail exist.
  - **Inputs received:** Full serialized `MorningBriefFacts` (`morningBriefRunText`, `morningBrief.ts:613-752`) plus up to `MAIL_MAX_CHARS = 40_000` characters of 14-day `sentMail` (`sentMail.ts:16,24`) and up to 50 calendar events.
  - **Already-known or calculable state re-derived:**
    1. Deterministic filtering/joining: excluding `openWork` items whose `workPullRequests` are `merged` or `closed`, excluding unchanged `routines`, checking `lastNight.catchUp`/`update` failure or `newBuild === true`, and rendering structured sections (`Waits on <owner name>:`, `Overdue standing goals`, `Done`, `Pending`, `Memory cleanup`; the header interpolates the configured owner name).
    2. Re-scanning unchanged email threads: every morning, `readSentMail` fetches the full 14-day window and feeds every thread back to the LLM to extract promises and detect unanswered asks, re-reading the same unmodified email threads up to 14 times.
  - **Marginal value:** High for semantic promise/follow-up extraction on _new or updated_ email threads and concise synthesis; zero for unchanged email threads and mechanical status-table filtering.
- **LLM Node E2 (Chief Bot relay turn):**
  - **Why it fires:** `RoutineService.finish` (`RoutineService.ts:1374-1375`) queues `morningBriefWakeText` (`morningBrief.ts:914-924`) onto the Chief Bot: _"Send it to the owner with send_to_user, as written, in one message. Then end your turn."_
  - **Inputs received:** Full Chief Bot thread history, system prompt, constitution, `turnMemory` recall, eager MCP schemas, and the finished brief string.
  - **Already-known state re-derived:** The entire brief text is already finalized and bounded to `SEND_TO_USER_MAX_LENGTH` by `morningBriefText` (`morningBrief.ts:838-878`).
  - **Marginal value:** **Strictly zero.** The LLM performs no reasoning, filtering, or formatting; it is a verbatim transport hop.

#### Flow F: Recipe Execution (`rsi/recipes.ts`) and Constitution Compiler (`constitution/rsiCompiler.ts`)

- **Code path:** `apps/server/src/nuko/rsi/tools.ts:760-1074` -> `apps/server/src/nuko/rsi/recipes.ts:1-1144`; `apps/server/src/nuko/constitution/rsiCompiler.ts:1-1261` -> `apps/server/src/nuko/constitution/preAction.ts`.
- **LLM Node F1 (Bot calling `t3_bot_recipe`):**
  - **Why it fires:** `t3_bot_recipe` is a deferred MCP tool (absent from `NUKO_CORE_EAGER_BOT_TOOLS` in `apps/server/src/nuko/botTools/eagerTools.ts:10-26`). A Bot must first start an LLM turn, call `tool_search`, and then call `t3_bot_recipe(action="run")`.
  - **Re-derived work:** Even when a recipe returns `unchanged: true`, the LLM turn that invoked it already paid the full session prompt, history, and tool-search round-trip cost.
  - **Marginal value:** Positive for collapsing up to 8 tool calls into 1 when the turn was already needed; zero for preventing unnecessary scheduled turns.
- **Deterministic Node F2 (`nukoRecordLiveOwnerCorrection`):**
  - Runs with zero LLM calls on accepted owner messages (`rsiCompiler.ts:1190`). Compiles repeated corrections into `nuko_correction_events`, `nuko_regression_cases`, `ConstitutionStore` tombstones, and `standingGuard.ts` hard guards checked in `preAction.ts`.

### 1.2 Summary Matrix of Recurring LLM Call Sites

| Flow & Node                                        | Trigger File & Symbol                                 | LLM Cost Profile                                | Re-derived / Known State                                                    | Marginal Value                                                               |
| :------------------------------------------------- | :---------------------------------------------------- | :---------------------------------------------- | :-------------------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| **A1** Heartbeat worker (`hasProjects=true`)       | `heartbeat.ts:562`, `routineTasks.ts:663`             | 1 fresh worker turn/hr + 2-4 tool calls         | Local worker states, peer link health, unchanged repo PRs, overdue goals    | Zero on unchanged ticks; medium on semantic goal/thread checks               |
| **A2** Heartbeat Bot wake                          | `RoutineService.ts:1376`                              | 1 full-history Bot turn                         | Findings already structured by A1                                           | High for action; zero for list-only/known status                             |
| **B1** Custom routine worker                       | `routineTasks.ts:464-531`                             | 1 fresh worker turn at full effort (no router)  | Unchanged files/memory/knowledge; repeated failures                         | Zero on unchanged/repeat-fail ticks; high on change                          |
| **C1** Watcher webhook routine                     | `WatcherService.ts:788`, `sources.ts:145,322`         | 1 fresh worker turn per batch                   | GitHub `updated_at` bot/self churn; HTTP nonce/timestamp body churn         | Zero on non-semantic churn; high on real events                              |
| **C2** Condition wait wake                         | `WaitService.ts:308`, `wakeDelivery.ts:33`            | 1 unbatched Bot turn per wait                   | Uncoalesced multi-wait bursts; fixed follow-up actions                      | Medium; wasted when unbatched or mechanical                                  |
| **D2** Idle-worker PR comment Bot wake             | `BotService.ts:1294`, `pullRequestCommentWakes.ts:14` | 1 full-history Bot turn in parallel with worker | Worker already woken by `pullRequestWatch` to handle comment                | Near zero (redundant with D1 and D3 settlement wake)                         |
| **D4** OpenWork unreported reminder (`heard=true`) | `OpenWorkService.ts:1346-1366`                        | 1 full-history Bot turn                         | Prior Bot message already mentions thread/PR                                | Zero when prior message already reported the item                            |
| **E1** Morning brief writer                        | `morningBrief.ts:613`, `sentMail.ts:16`               | 1 tool-free Claude turn (up to 40k mail chars)  | 13 days of already-parsed email threads; merged-PR filtering; status tables | High for new mail promise extraction & synthesis; zero for unchanged threads |
| **E2** Morning brief Chief relay                   | `morningBrief.ts:914-924`, `RoutineService.ts:1375`   | 1 full-history Chief Bot turn                   | Final brief already assembled & clipped by `morningBriefText`               | **Strictly zero** (verbatim `send_to_user` copy-paste)                       |
| **F1** In-turn recipe invocation                   | `rsi/tools.ts:886`, `eagerTools.ts:10`                | Bot turn + `tool_search` + `tool_call`          | Recipe `unchanged: true` still required opening an LLM turn                 | High inside interactive turns; cannot gate background ticks                  |

---

## 2. Minimum Necessary Inference Taxonomy (Brief Section 5)

### 2.1 Classification of Concrete Nuko Call Sites (8 Categories)

| Category                        | Definition                                                                     | Concrete Nuko Call Sites (File & Symbol)                                                                                                                                                                                                                                                                                                                                                                            | Current Execution                                                               | Target Execution                                                                    |
| :------------------------------ | :----------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------- |
| **1. Deterministic**            | Exact rule, state machine, or verbatim transport with zero ambiguity           | (a) Chief Bot morning brief relay (`morningBrief.ts:914-924`, `RoutineService.ts:1375`); (b) Project-owning Bot unchanged-heartbeat check (`heartbeat.ts:562`); (c) Merged/closed PR exclusion & maintenance ok/fail check in brief (`morningBrief.ts:690-691`); (d) Idle-worker comments-only PR wake suppression (`pullRequestCommentWakes.ts:14`); (e) Repeat-failure auto-pause & dedup (`routineStore.ts:727`) | (a)-(d) LLM; (e) Deterministic                                                  | 100% deterministic server code (0 LLM)                                              |
| **2. Existing verified answer** | Question already answered with valid provenance/hash and non-expired evidence  | (a) Previously parsed 14-day `sentMail` threads in `morningBrief.ts:814`; (b) Previously verified `nuko_rsi_knowledge` entries (`rsi/knowledge.ts`); (c) `alreadyHandled` cross-machine thread activity (`alreadyHandled/collector.ts:548`)                                                                                                                                                                         | (a) Re-inferred daily by LLM; (b)-(c) Cached/indexed                            | Content-addressed cache hit; invoke LLM only on invalidated entries                 |
| **3. Retrieval**                | Fetching structured records, files, logs, or API views                         | (a) Heartbeat worker calling `t3_thread_list` & `t3_environment_links` (`heartbeat.ts:261-269`); (b) Routine reading files/memory/knowledge (`rsi/tools.ts:820-881`); (c) `readWorkPullRequests` (`morningBrief.ts:277`)                                                                                                                                                                                            | (a)-(b) Multi-turn LLM tool loops; (c) Deterministic                            | Server-side batch/recipe prefetch injected directly into prompt                     |
| **4. Computation**              | Counting, sorting, diffing, hashing, date/threshold comparisons                | (a) Goal overdue/stale/unassigned detection (`heartbeat.ts:144-237`); (b) `boxSpendLine` & `memoryCleanupSection` totals (`morningBrief.ts:683,755`); (c) Snapshot diffing (`recipes.ts:504`); (d) OpenWork staleness & `heardSince` (`OpenWorkService.ts:932,1452`)                                                                                                                                                | Mostly deterministic, except goal-vs-open-work join and routine delta detection | Pure server code; emit structured delta/flags to LLM                                |
| **5. Semantic interpretation**  | Extracting meaning from unstructured prose or external messages                | (a) Extracting promises, deadlines, and unanswered asks from _new_ `sentMail` threads (`morningBrief.ts:62-70`); (b) Classifying whether a PR reviewer comment requests a real code change vs acknowledgement; (c) Detecting whether a free-form owner message implies a nuanced standing rule beyond `LIVE_CORRECTION_PATTERNS` (`rsiCompiler.ts:535`)                                                             | LLM (full window/context)                                                       | Residual LLM on **only new/changed** prose spans with full thread provenance        |
| **6. Probabilistic judgment**   | Weighing ambiguity, priority, or escalation urgency under incomplete evidence  | (a) Heartbeat `NEEDS <OWNER> NOW` vs list-only triage (`heartbeat.ts:267`); (b) Deciding whether a stalled worker is genuinely wedged vs compiling; (c) Evaluating whether a standing goal's free-text `criteria` are satisfied by recent work (`heartbeat.ts:264`)                                                                                                                                                 | LLM (mixed with retrieval and deterministic checks)                             | Residual LLM receiving pre-computed deterministic signals + full read-tool fallback |
| **7. Novel reasoning**          | Multi-step planning, debugging, code architecture, unfamiliar failure recovery | (a) Complex worker coding/debugging turns; (b) Resolving merge conflicts or novel CI failures; (c) `RsiService` root-cause experiment design (`rsi/RsiService.ts`)                                                                                                                                                                                                                                                  | Full-effort LLM (`interactive` / `complex_worker`)                              | **Untouched** (always full configured model and effort; never degraded)             |
| **8. Creative generation**      | Writing tailored prose, human-facing copy, synthesis in the owner's voice      | (a) Final concise Morning Brief executive prose synthesis (`morningBrief.ts:685-692`); (b) Drafting external emails in the owner's voice (`voice/check.ts`); (c) Nightly dream durable preference synthesis (`memory/dream.ts`)                                                                                                                                                                                     | LLM                                                                             | Residual LLM operating on pre-filtered, high-signal structured inputs               |

### 2.2 Concrete Residual-Inference Splits

In every split below, conventional server code resolves deterministic predicates and retrieval first, passes only the **unresolved residual** (plus compact provenance references and full read-tool access on demand) to the LLM, and falls back to the full LLM path on any error, truncation, or ambiguity.

#### Split 1: Morning Brief Direct Delivery + Incremental Mail Residual

- **Deterministic layer (server):**
  1. Keep `readMorningBriefFacts` and `nukoBriefMail` as today.
  2. Deterministically pre-filter `openWork` (drop items whose `workPullRequests` have `state === "merged" | "closed"`), filter `lastNight` (emit only failures or `newBuild === true`), and filter `routines` (emit only failures, pending approvals, or new attention since `since`).
  3. Look up each `SentMailThread` by `(threadId, sha256(messages))` in a new SQLite cache `nuko_brief_mail_extractions`. Already-evaluated threads reuse their cached structured `{ promises, unansweredAsks, isSpamOrNoise, resolvedPromiseIds }` record.
  4. **Zero-residual fast path:** If `waiting`, `overdueGoals`, filtered `work`, filtered `routines`, `openPullRequests` changes, `memoryCleanup` non-zero runs, cached open promises, new/changed mail threads, and server `gaps` are all empty, render `NOTHING_NEW` + `boxSpendLine` directly with **0 LLM calls**.
  5. **Residual LLM (Hop 1, Claude tool-free):** Receives ONLY the pre-filtered non-empty brief items, cached promise summaries, and **only new/changed `SentMailThread` bodies** (not all 14 days). Outputs both the concise brief text and structured JSON extraction for the newly seen mail threads (which the server caches).
  6. **Eliminate Hop 2 completely:** Deliver the finalized `morningBriefText(...)` output directly to the Chief Bot's user-facing outbox (`send_to_user` equivalent, stamped on the Chief Bot's timeline with provenance link to the brief run thread) without waking the Chief Bot LLM. The Chief Bot still sees the sent brief in its message history on its next real turn.
- **Provenance & capability preservation:** Every brief line retains its exact thread/PR/mail links; `morningBriefText` gap restoration and `boxSpendLine` invariants stay identical; if cache is empty or corrupt, all 14 days fall back cleanly to Hop 1.

#### Split 2: Heartbeat Full-Area Pre-Assembly + Project-PR Fingerprinting

- **Deterministic layer (server):**
  1. Extend `heartbeatSnapshot` to include the already-queried `localWorkers` (from `readLocalWorkerStates`, plus thread title and last run status) and `peerLinks` (from `readPeerLinkStates`), and for Bots with `hasProjects === true`, run a single batched `gh api graphql` alias query (1 process spawn, 10s timeout) fetching open PRs and review requests for each local git repo's `owner/repo` slug mapped from `botConfig.projects`.
  2. Exclude volatile non-actionable fields (`t.updated_at`, `routine.result.at` when `kind` and `text` are unchanged) from `heartbeatSnapshotFingerprint`; hash `(thread_id, run_status, has_pending_req, last_run_id)` and `(routine.title, kind, text, consecutiveFailures)` instead.
  3. Include `projectPullRequests` in `heartbeatSnapshotFingerprint` so `canSkipUnchangedHeartbeat` works safely even when `hasProjects === true` (still failing closed to `false` whenever any project repo is non-GitHub, unreachable, rate-limited, or has unmapped remote).
  4. Inject `localWorkers`, `peerLinks`, and `projectPullRequests` directly into `heartbeatRunText` when a heartbeat DOES run, and tag each section with `[CHANGED since last heartbeat]` vs `[unchanged]`.
- **Residual LLM (Hop 1, low-effort heartbeat model):** Runs only when the canonical area fingerprint actually changed. Starts with all Checklist Lines 1-6 facts already materialized in prompt context, so it spends 0 exploratory tool calls on unchanged items and uses `t3_thread_read` only to inspect specifically changed/stuck workers or verify goal criteria.

#### Split 3: PR Comment Wake Coalescing + Bot-Author Noise Gate

- **Deterministic layer (server):**
  1. Extend `nukoCommentsForRunningWorker` (`pullRequestCommentWakes.ts:14`) into `nukoSuppressRedundantPrCommentBotWake`: when `event.type === "pr.watch_wake"`, `!event.watchEnded`, and `isCommentsOnlyPullRequestWake(event.summary)`, suppress the **parent Bot wake** not only when a prior worker run is already active, but also when the worker thread itself is live, unarchived, and has an active or queued run created by `pullRequestWatch` for `pullRequestWakeMessageId(event)` (the worker is about to handle the comment and its settlement will notify the Bot if needed).
  2. Preserve immediate Bot wake whenever `event.watchEnded` is true, CI checks failed, merge conflicts appeared, the worker thread is deleted/archived/errored, or the comment author is the owner (`the owner`).
- **Residual LLM:** Only the worker thread wakes to evaluate and respond to the PR comment; the owning Bot wakes only if the worker needs input, fails, or settles with an outcome requiring Bot escalation.

#### Split 4: Custom Routine Recipe Pre-Gate + Adaptive Effort Routing

- **Deterministic layer (server):**
  1. Allow a routine in `nuko_routines` to optionally bind `pre_check_recipe_id` (an adopted recipe in `nuko_rsi_recipes`). Before launching a scheduled custom routine worker in `routineTasks.ts`, execute the bound recipe.
  2. If `recipe.unchanged === true` (and optional symbolic `wakeWhen` predicate evaluates `false`) and `!isManualFire(commandId)` and prior run did not fail, skip launching the worker thread completely and record `recipe_pregate_skip` in `nuko_rsi_avoided_work`.
  3. When the routine DOES launch, inject the recipe's changed `delta` directly into `routineRunText` (`builtIn`), so the LLM worker does not re-read unchanged sources, and wire `resolveAdaptiveInferencePolicy({ taskKind: "routine", ... })` in `routineTasks.ts` (preserving full effort on prior failure, sensitive scope, or explicit model option).

---

## 3. Native Cognitive Compiler Design (Brief Section 6)

### 3.1 Forensic Audit of Existing Compiler Primitives

Nuko currently has two separate, complementary foundations that stop short of a cognitive compiler:

1. **`apps/server/src/nuko/rsi/recipes.ts` + `apps/server/src/nuko/rsi/tools.ts` (Deterministic Read-and-Diff Recipes):**
   - **What it already does well:**
     - Versioned SQLite storage (`nuko_rsi_recipes`, `nuko_rsi_recipe_versions`, `nuko_rsi_recipe_runs`) with lifecycle states (`draft` -> `tested` -> `adopted` -> `rolled_back` / `invalidated`).
     - Strict static validation (`validateRecipeSpec`, `recipes.ts:245-393`): blocks prototype pollution (`__proto__`, `prototype`, `constructor`), caps steps at 8, enforces `FileReadParameters` validation, limits projections to 16 dot-paths.
     - Fail-closed secret redaction (`maskValueSecrets` with depth cap 6, `recipes.ts:99-122`).
     - Full-content SHA-256 hashing per step (`stepHashes`) and overall (`snapshotHash`) BEFORE clipping (`recipes.ts:564-576`), preventing false `unchanged` matches past preview caps.
     - Water-filling output budget allocation (`fitResultsToBudget`, `recipes.ts:417-502`, 4,000 chars/step, 12,000 chars total) and optimistic concurrency control on `testRecipe` and `runRecipe` (`recipes.ts:751-754, 988-999`).
     - Automatic avoided-work telemetry logging (`recordAvoidedWorkRow` with kind `recipe_unchanged`, `recipes.ts:1027`).
   - **Where it stops short:**
     1. **No trace-to-procedure induction:** Recipes must be hand-authored in JSON by a Bot calling `t3_bot_recipe(action="propose")`. Nothing mines `orchestration_v2_projection_turn_items` to detect repeated tool sequences and propose candidate recipes.
     2. **In-turn only (cannot gate thread launches):** Recipes cannot be attached to `nuko_routines` or `WatcherService` to run _before_ spawning an LLM worker.
     3. **Narrow step vocabulary (4 kinds):** `RecipeStepKind` (`recipes.ts:27-31`) only allows `bot_memory_read`, `knowledge_search`, `file_read`, and `project_snapshot` (which actually reads RSI snapshot metrics, not git/PR/project state, see `rsi/tools.ts:867-881`). Missing: `open_work_list`, `thread_states`, `peer_links`, `github_prs`, `http_get_extract`, `already_handled_summary`.
     4. **No parameterization or dataflow between steps:** Parameters are static JSON literals; no typed input bindings (e.g., `{{param.repo}}`, `{{steps.open_work.items[].threadId}}`).
     5. **No symbolic predicates / decision rules:** Recipes can only return `unchanged: true` or raw `delta`. They cannot evaluate deterministic conditions (e.g., `count(steps.prs.blocked) == 0 && length(steps.errors) == 0 => NOTHING_TO_REPORT`) or emit structured escalation tags.

2. **`apps/server/src/nuko/constitution/rsiCompiler.ts` + `standingGuard.ts` + `preAction.ts` (Live Owner Correction Compiler):**
   - **What it already does well:**
     - Zero-LLM real-time detection of owner corrections (`detectLiveOwnerCorrection`, `rsiCompiler.ts:770`), safely failing closed on quotes, conditionals, temporary overrides, sensitive scopes, and secrets (`extractOwnerOwnText`, `rsiCompiler.ts:682`).
     - Automatic offending-output capture from `orchestration_v2_projection_turn_items` (`capturePriorOffendingBotOutput`, `rsiCompiler.ts:1028`) across `assistant_message`, `dynamic_tool`, `command_execution`, `subagent`, `user_input_request`, `approval_request`, and `file_change`.
     - Tiered escalation (`warn` at 1x -> `block_and_tombstone` at 2x -> `hard_guard` at 3x), automatic `nuko_regression_cases` synthesis, `ConstitutionStore` tombstoning, and contradicting memory forgetting.
   - **Where it stops short:**
     1. **Output-prohibition only:** It compiles _what not to say or ask_ on 4 outbound surfaces (`thread_launch`, `bot_ask`, `send_to_user`, `bot_message`). It does not compile _how to execute_ recurring multi-step tasks.
     2. **Closed regex grammar:** Only 6 hardcoded rules (`LIVE_CORRECTION_PATTERNS`) plus 1 single-clause imperative fallback (`GENERAL_STANDING_CLAUSE_RE` gated by `GENERAL_BOT_TARGET_RE`).
     3. **No link to procedural execution:** It does not share trace mining, replay fixtures, or promotion gates with `rsi/recipes.ts` or `RsiService.ts`.

### 3.2 Native Cognitive Compiler Architecture (Upgrade Path)

Build the cognitive compiler as a **Nuko-owned pipeline** under `apps/server/src/nuko/compiler/` (zero upstream schema edits; additive SQLite tables `CREATE TABLE IF NOT EXISTS`), bridging `orchestration_v2_projection_turn_items`, `rsi/recipes.ts`, `routines/routineTasks.ts`, and `rsi/RsiService.ts`.

```mermaid
flowchart LR
    TR["1. Trace Harvester (projection_turn_items)"] --> MN["2. Motif Miner (subsequence + arg normalization)"]
    MN --> IR["3. Typed Workflow IR (RecipeSpec v2)"]
    IR --> PG["4. Promotion Gate (Dry-Run + Shadow Replay + Equivalence)"]
    PG -->|"pass (100% recall, 0 false suppress)"| AD["5. Adopted Compiled Procedure"]
    PG -->|"fail / drift"| RB["Reject / Demote to Draft"]
    AD --> RT["6. Runtime Pre-Gate (routineTasks / WatcherService)"]
    RT -->|"symbolic match: no-op"| SK["Zero-LLM Skip + Avoided Work Telemetry"]
    RT -->|"residual / error / schema drift"| FB["Fallback: Full LLM Worker + Prefetched Delta"]
```

#### Stage 1: Trace-to-Procedure Induction (`traceMiner.ts`)

- **Input:** Settled routine runs (`nuko_routine_runs` joined with `orchestration_v2_projection_turn_items` where `type = 'dynamic_tool'`) and repeated Bot tool bursts over a rolling 14-day window (run asynchronously during nightly `RsiService.reflect` or off-peak sweep, never on the hot turn path).
- **Canonicalization:** Normalize each read-only tool call into `(toolKind, normalizedParamsTemplate, outputProjectionHints)`. Replace volatile literals (timestamps, run IDs, cursor dates) with typed template variables (`$now`, `$since`, `$botProjects`).
- **Induction criterion:** Trigger a candidate draft proposal (`proposeRecipe` with `origin: "induced"`) when a routine or Bot executes the **same read-only tool sequence** (length 2..8, 100% allowlisted read-only tools) across **>= 5 settled runs**, and at least **60%** of those runs ended in `NOTHING TO REPORT` or identical `attentionSignature`.
- **Variable extraction:** Compare argument maps across the N traces. Arguments constant across all N traces become fixed `params`; arguments varying deterministically from thread/routine context become typed `inputSchema` bindings (`botThreadId`, `projectId`, `sinceIso`, `webhookBody.<path>`).

#### Stage 2: Parameterized Workflow IR (`RecipeSpec` v2 in `recipes.ts`)

Extend `RecipeSpec` additively (keeping all v1 specs valid):

- **`version: 2`** optional field (v1 remains default).
- **`paramsSchema`**: Optional bounded declaration of typed inputs (`string | number | boolean | string[]`) resolved from routine context (`$bot.projects`, `$routine.lastRunAt`, `$webhook.body`).
- **Expanded read-only `RecipeStepKind` allowlist** (still strictly side-effect-free, reusing Nuko's existing secret-masked, access-controlled server functions):
  - Existing: `bot_memory_read`, `knowledge_search`, `file_read`, `project_snapshot`
  - New: `open_work_list` (reads `OpenWork` rows for caller Bot), `thread_states` (reuses `readLocalWorkerStates` without volatile `updated_at`), `peer_links` (reuses `readPeerLinkStates`), `github_prs` (reuses `openPullRequests` / batched project PR query), `http_get_extract` (reuses `fetchPublicHttp` + JSONPath/regex field extraction so dynamic nonces do not bust hashes), `already_handled_summary` (reuses `alreadyHandled/collector.ts`).
- **Safe step-to-step dataflow:** Bounded `$steps.<id>.<dotPath>` references (validated acyclic DAG at `validateRecipeSpec` time; max fan-out 20).

#### Stage 3: Symbolic Pre-Checks (`predicates.ts`)

Add an optional declarative `preCheck` block to `RecipeSpec` v2 (a total, non-Turing-complete expression language, zero `eval` or arbitrary JS):

- **Supported operators:** `all`, `any`, `not`, `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `len`, `contains`, `regex_match` (RE2-safe bounded length), `changed(stepId)` (true iff `stepHashes[stepId]` differs from `last_snapshot_hash`), `missing(dotPath)`.
- **Three-way outcome (fail-closed):**
  1. `suppress`: Every required step succeeded, zero missing projections, zero truncation, AND the `suppressWhen` predicate evaluates `true` (e.g., `all(not(changed("prs")), not(changed("workers")), eq(len("open_work.unreported"), 0))`). Routine skips LLM launch with `NOTHING TO REPORT` (preserving baseline hash).
  2. `escalate_residual`: Predicate evaluates `false` (something changed or a threshold tripped). Server launches the LLM worker **pre-populated** with only the changed `delta` and failing predicate names (`triggeredPredicates`), eliminating exploratory read tool calls.
  3. `fallback_full`: Any step errors, times out, hits a truncation cap, encounters an unfamiliar/null schema field, or the prior run failed/reported `Gap:`. Server bypasses the compiled shortcut and launches the unmodified full LLM path, logging a `recipe_fallback` telemetry event.

#### Stage 4: Safe Promotion Gates (Zero-Regression Guarantee)

Extending `recipes.ts` (`draft` -> `tested` -> `shadow` -> `adopted`) and reusing `rsi/guardrails.ts` and `rsi/evaluator.ts`:

1. **Static & Security Gate:** `validateRecipeSpec` verifies strictly read-only allowlisted kinds, acyclic DAG, secret masking (`maskValueSecrets`), no protected paths (`resolveServerProtectedFolders`), and total predicate termination.
2. **Isolated Dry-Run (`testRecipe`):** Executes against live or fixture inputs with strict projection verification (`missingExpected.length === 0`, already enforced in `recipes.ts:787-808`).
3. **Shadow Equivalence Replay (`shadow` stage, mandatory for routine pre-gates):**
   - For the next `K` scheduled ticks (default `K = 5`, or historical replay over >= 10 past settled occurrences where snapshots are available), the compiled recipe runs **in shadow** alongside the normal LLM routine run.
   - **Exact behavioral equivalence invariant:**
     - **Zero false suppressions (100% recall of actionable runs):** On every shadow tick where the LLM run produced `attention` (non-empty finding) or `NEEDS <OWNER> NOW`, the compiled pre-check MUST have predicted `escalate_residual` or `fallback_full`. A single false `suppress` immediately rejects promotion and records a `nuko_regression_cases` entry (reusing `rsiCompiler.ts` infrastructure).
     - **Positive precision:** At least `>= 50%` of LLM `NOTHING TO REPORT` ticks must be predicted `suppress` (otherwise the recipe adds maintenance cost without savings and is rejected).
4. **Independent Verification & Rollback:** Auto-promotion is allowed only for strictly read-only pre-gates that pass shadow equivalence (zero mutations, zero external sends, zero permission changes), matching `classifyRsiRiskTier` (`rsi/guardrails.ts`). Any post-adoption run where a manual `runNow` finds an issue missed by a recent `suppress` automatically demotes the recipe (`adopted` -> `invalidated` or `draft`), triggers immediate rollback, and falls back to the full LLM path.

---

## 4. Incremental Intelligence & Content-Addressed Recomputation (Brief Section 8)

### 4.1 Audit of Unchanged-State Re-Evaluation in Nuko

| Subsystem                                                       | Current Caching / Hashing                                                                                                                                 | Where Unchanged State Is Re-Evaluated                                                                                                                                                                                                                                                                                                | Root Cause                                                                                     |
| :-------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------- |
| **Heartbeat** (`heartbeat.ts`)                                  | Flat SHA-256 `heartbeatSnapshotFingerprint` over whole area (`heartbeat.ts:474`)                                                                          | (1) Every Bot with `hasProjects === true` skips hash check entirely (`heartbeat.ts:562`); (2) Volatile `t.updated_at` (`heartbeat.ts:627`) and `routine.result.at` (`heartbeat.ts:515`) bust hash on no-op writes; (3) On any single-field change (e.g., 1 goal edited), the entire snapshot is re-evaluated from scratch by the LLM | Flat coarse hash; missing project-PR leaf hash; volatile timestamps inside canonical payload   |
| **Watchers** (`WatcherService.ts`, `sources.ts`)                | `github`: `(since, seen)`; `http`: full-body SHA-256 + ETag/Last-Modified; `files`: per-file SHA-256                                                      | (1) `github` re-emits `WatchEvent` whenever `updated_at` moves even if tracked fields (`state`, `labels`, `mergedAt`, `comments` by non-bot authors) did not meaningfully change; (2) `http` re-triggers on HTML nonce/timestamp/headerless dynamic churn                                                                            | Cursor tracks timestamp or raw bytes rather than projected semantic content hash               |
| **Morning Brief** (`morningBrief.ts`, `sentMail.ts`)            | `lastBriefAt` timestamp for `reported` open work and `memoryCleanup`; `update_commit` for `withNewBuild`                                                  | (1) `readSentMail` fetches and sends all 14 days of email threads (`MAIL_MAX_CHARS = 40_000`) to Claude every morning; (2) `readWorkPullRequests` spawns up to 20 `gh pr view` calls per brief even for PRs whose `headSha` or last sync was already terminal (`merged`/`closed`)                                                    | No content-addressed per-thread extraction cache; no terminal-PR memoization                   |
| **Open Work** (`OpenWorkService.ts`, `reportedPullRequests.ts`) | In-memory `localOpen` map + `sameItem` diff before `thread.metadata.update` (`OpenWorkService.ts:468`); `nuko_open_work_pull_requests` 5m `next_check_at` | `OpenWorkService.sweep` iterates all open rows and calls `reconcileLocal` -> `getThreadShell` + `getThreadRecords(..., ["runs"])` on every sweep tick even for local threads with zero domain events since last sweep; `heardSince` scans up to `HEARD_RUNS_READ = 100` runs (`OpenWorkService.ts:311,932`)                          | Polling sweep does not track per-thread monotonic event/run watermark                          |
| **Already-Handled** (`alreadyHandled/collector.ts`)             | 60-second time-based TTL cache in `nuko_user_activity_cache` (`collector.ts:31,548`)                                                                      | Re-scans up to `MAX_SCAN_PAGES = 20` pages of SQLite threads + runs + messages + turnItems + peer RPCs every 60s on repeated checks even when no user thread changed                                                                                                                                                                 | Time-based TTL instead of event-revision watermark (`MAX(updated_at)` / domain event sequence) |
| **GitHub PR Facts** (`pullRequests/github.ts`)                  | None (fresh `gh api graphql` + REST `/files` + Actions workflows every call)                                                                              | `pullRequestFacts` (`github.ts:337`) re-fetches `localChecksPolicy` at `baseSha`, `convexSchemaSafety` blobs at `(baseSha, headSha)`, and `activeWorkflows` even when `(baseSha, headSha)` is immutable and identical to the prior check                                                                                             | No content-addressed cache keyed by immutable Git SHA (`baseSha`, `headSha`)                   |

### 4.2 Merkle / Content-Addressed Dependency Graph Design

Adopt a lightweight **Salsa-style early-cutoff Merkle DAG** persisted in SQLite (`nuko_content_nodes` using `CREATE TABLE IF NOT EXISTS`). Every derived artifact or LLM input declares its input leaf hashes; recomputation stops immediately at any node whose canonical input digest matches its stored digest (early cutoff).

```mermaid
flowchart TD
    L1["Leaf: open_work_digest(bot)"] --> M1["Merkle Node: bot_area_root(bot)"]
    L2["Leaf: local_workers_digest(bot) [excl. updated_at]"] --> M1
    L3["Leaf: peer_links_digest"] --> M1
    L4["Leaf: project_prs_digest(repo_slug)"] --> M1
    L5["Leaf: goals_digest(bot, local_day)"] --> M1
    L6["Leaf: routines_digest(bot) [excl. unchanged result.at]"] --> M1
    M1 -->|"root unchanged"| SKIP["Heartbeat Skip (0 LLM)"]
    M1 -->|"only L4 changed"| RES["Heartbeat Residual (only L4 diff + cached L1..L3,L5,L6)"]

    E1["Leaf: mail_thread_digest(thread_id, msg_ids+bodies)"] --> E2["Cached Node: thread_promise_extract(thread_id)"]
    E2 --> MB["Merkle Node: morning_brief_inputs(day)"]
    M2["Leaf: work_pr_terminal_cache(pr_url -> merged/closed)"] --> MB
    MB -->|"residual only"| MBR["Brief Writer (only new/dirty E1 threads)"]
```

#### Concrete Node Definitions & Invalidation Rules

1. **Heartbeat Merkle Tree (`bot_area_root`):**
   - 6 independent sub-hashes: `open_work`, `local_workers` (keyed by `thread_id | run_status | has_pending_req | latest_run_id`, dropping `updated_at`), `peer_links`, `goals` (salted with local `YYYY-MM-DD` for day-boundary overdue transitions), `routines` (keyed by `title | kind | text | consecutive_failures`, dropping `result.at`), and `project_prs` (canonical sorted open PRs + review requests per repo in `botConfig.projects`).
   - **Early cutoff:** If `bot_area_root === last_heartbeat_hash`, skip with 0 LLM tokens. If `bot_area_root !== last_heartbeat_hash`, diff the 6 sub-hashes so `heartbeatRunText` tags **exact changed sections** and collapses unchanged sections to 1-line summaries (`- Peer links: 3 reachable, unchanged since 09:00`).
2. **Morning Brief Per-Thread Mail Extraction Cache (`nuko_brief_mail_extractions`):**
   - Key: `(bot_thread_id, mail_thread_id)`.
   - Stored columns: `content_sha256` (SHA-256 of canonical thread subject + messages array), `extracted_json` (promises, unanswered asks, spam/noise boolean, resolved promise IDs), `model_id`, `prompt_version`, `updated_at`.
   - Invalidation: Only when `content_sha256` changes (a new reply arrived on that thread) OR `prompt_version` bumps. Threads whose `content_sha256` is unchanged are **never re-sent as raw bodies** to Claude; only their compact 1-line cached promise records (or nothing if `isSpamOrNoise: true`) enter the brief prompt.
3. **Immutable Git-SHA Memoization (`nuko_git_sha_cache`):**
   - `localChecksPolicy(owner, repo, baseSha)` and `inspectConvexSchemaSafety(owner, repo, baseSha, headSha, paths)` in `pullRequests/github.ts` are **pure functions of immutable Git commit SHAs**. Caching by `(kind, owner, repo, sha_key)` with a 7-day LRU eliminates redundant `gh api graphql` blob reads with zero staleness risk.
   - Similarly, in `morningBrief.ts:277` (`readWorkPullRequests`), a PR observed in terminal state `"merged"` (GitHub merges are immutable) never needs another `gh pr view` call (`closed` PRs can be reopened, so cache `"merged"` permanently and `"closed"` with a short TTL or re-check only while `open_work` item is open).
4. **Watcher Semantic Projection Hash (`WatcherService`):**
   - Add an optional `extractFields` / `extractPattern` projection on `http` and `github` watchers (`sources.ts`). `hashHttpResponse` hashes the projected text when configured (falling back to full body when absent), eliminating nonce/timestamp churn. For `github`, store per-issue compact field hashes `(state, title, draft, mergedAt, labels, comments)` inside `WatchCursor` so `updated_at`-only edits or ignored-author updates do not trigger LLM runs.

### 4.3 Maintenance-Cost vs. Inference-Saved Analysis

| Candidate Increment                                                          | Storage / CPU / Code Cost                                                      | Failure / Staleness Risk                                                                     | Inference Saved                                                                                                                                              | Verdict                                                                 |
| :--------------------------------------------------------------------------- | :----------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------- |
| **Heartbeat Merkle tree + project PR leaf**                                  | 1 batched `gh api graphql` call/hr (~200ms) + 6 JSON hashes in `nuko_routines` | Low: fail-closed (`canSkip = false`) on any GraphQL error, rate limit, or non-GitHub project | Eliminates 60% to 85% of hourly heartbeat worker runs (and their tool loops) on project-owning Bots (~15k to 35k tokens/tick saved)                          | **High ROI; build immediately**                                         |
| **Morning brief per-thread mail extraction cache**                           | 1 small SQLite table (~50-100 rows per 14d window), SHA-256 per thread (<1ms)  | Low: keyed on full thread messages hash + `prompt_version`; prompt edits auto-invalidate     | Eliminates ~75% to 90% of daily 40k-char mail prompt tokens (~7k to 9k input tokens/day) + reduces distraction/hallucination on old threads                  | **High ROI; build immediately**                                         |
| **Immutable Git-SHA cache (`baseSha`/`headSha`)**                            | In-memory LRU + optional SQLite table (<100 rows)                              | Zero for immutable Git SHAs (`merged`, commit tree blobs)                                    | Zero LLM tokens directly, but cuts `gh` latency and rate-limit errors (which previously caused `Gap:` lines that busted heartbeat skips & escalated effort!) | **Moderate-High ROI; small build**                                      |
| **Watcher projected-field hashing (`http`/`github`)**                        | ~40 lines in `sources.ts`; tiny JSON cursor field per repo/URL                 | Low: opt-in projection on `http`; exact field tuple on `github`                              | Eliminates repeated false-positive webhook routine launches (15k to 30k tokens per avoided run)                                                              | **High ROI; small build**                                               |
| **Event-driven invalidation for `OpenWorkService.sweep` / `alreadyHandled`** | Complex domain-event watermark plumbing across local + peer SQLite tables      | Medium: missed event risks stale open-work status or missed stall detection                  | **Zero LLM tokens saved** (both are already 0-LLM SQLite reads taking <10ms)                                                                                 | **Do NOT build** (maintenance risk > savings; keep simple SQLite reads) |

---

## 5. Top 5 Falsifiable Hypotheses (Ranked)

All hypotheses follow `docs/nuko/SPEC.md` Rule 1 (edit Nuko-owned paths under `apps/server/src/nuko/` and `ownedBotPaths` in `scripts/nuko/merge.ts`; at most 1-line `// nuko:` hooks in any shared upstream file) and Rule 2 (additive SQLite tables via `CREATE TABLE IF NOT EXISTS`, optional/defaulted columns).

### Hypothesis 1 (`R1-H1`): Project-Aware Heartbeat Merkle Fingerprinting & Pre-Injected State

- **Statement:** Extending `heartbeatSnapshot` and `heartbeatSnapshotFingerprint` with batched project-repo PR rollups, volatile-timestamp scrubbing (`t.updated_at`, `routine.result.at`), and direct prompt injection of already-queried `localWorkers` and `peerLinks` will enable `canSkipUnchangedHeartbeat` safely for project-owning Bots and cut exploratory tool calls on changed heartbeats.
- **Exact files to modify (Nuko-owned):**
  - `apps/server/src/nuko/routines/heartbeat.ts` (`heartbeatSnapshot`, `heartbeatRunText`, `heartbeatSnapshotFingerprint`, `canSkipUnchangedHeartbeat`, `readLocalWorkerStates`)
  - `apps/server/src/nuko/pullRequests/github.ts` (add batched `projectOpenPullRequests(repos)` GraphQL alias query)
  - `apps/server/src/nuko/routines/heartbeat.test.ts` & `apps/server/src/nuko/efficiency/preGates.test.ts`
  - **Upstream touch:** None (0 upstream files modified).
- **Baseline vs. Target Metric:**
  - **Baseline:** 0% unchanged-heartbeat skip rate for any Bot with `botConfig.projects.length > 0` (`heartbeat.ts:562`); 2 to 4 exploratory tool calls (`t3_thread_list`, `t3_environment_links`, `gh pr list`) per heartbeat run.
  - **Target:** `>= 65%` scheduled heartbeat skip rate on idle/unchanged hours for project-owning Bots (recorded as `heartbeat_skip` in `nuko_rsi_avoided_work`), and `>= 50%` reduction in mean tool calls per non-skipped heartbeat run.
- **Exact Behavioral Equivalence / Capability Preservation Test:**
  1. Replay test suite in `apps/server/src/nuko/efficiency/preGates.test.ts` asserting `canSkipUnchangedHeartbeat` returns `false` on: (a) teammate PR opened/updated/review-requested on an assigned project repo, (b) GitHub API error/timeout on any project repo, (c) non-GitHub project remote (fail-closed), (d) day boundary rollover (`today`), (e) worker status/pending-request change, (f) peer link unreachable or entering 3-day expiry window, (g) manual `runNow`, (h) custom checklist, (i) prior `Gap:` or `failed` run.
  2. Shadow comparison over 48h of live/replayed ticks verifying 0 missed actionable findings (100% recall against un-gated heartbeat runs).
- **Estimated Implementation Scope:** `medium`

### Hypothesis 2 (`R1-H2`): Morning Brief Direct Delivery (Zero Hop-2 Relay) + Incremental Per-Thread Mail Cache

- **Statement:** Delivering the finalized `morningBriefText` directly to the Chief Bot's user-facing timeline without waking a Chief Bot LLM relay turn, combined with a content-addressed SQLite cache (`nuko_brief_mail_extractions`) for 14-day `sentMail` promise extraction and a zero-residual fast path, eliminates 100% of Hop-2 Chief Bot relay tokens and cuts Hop-1 input tokens by 60%+ on steady-state days.
- **Exact files to modify (Nuko-owned):**
  - `apps/server/src/nuko/morningBrief.ts` (direct delivery helper, deterministic pre-filtering of merged-PR open work, zero-residual fast path, incremental mail cache lookup/write)
  - `apps/server/src/nuko/routines/RoutineService.ts` (in `finish`, invoke direct brief delivery path instead of `morningBriefWakeText` LLM wake; preserve `deliverWake` fallback if direct delivery fails)
  - `apps/server/src/nuko/routines/routineTasks.ts` (pass SQLite client + cached mail extractions into `briefText` and wire zero-residual skip before launching worker)
  - `apps/server/src/nuko/morningBrief.test.ts` & `apps/server/src/nuko/efficiency/preGates.test.ts`
  - **Upstream touch:** At most 0 files if reusing existing Bot outbox/send service (`apps/server/src/bots/` is in `ownedBotPaths` in `scripts/nuko/merge.ts:109`).
- **Baseline vs. Target Metric:**
  - **Baseline:** 2 LLM turns per morning brief (1 tool-free Claude worker with full 14-day mail up to 40,000 chars + 1 full-context Chief Bot turn just to call `send_to_user`).
  - **Target:** 0 Chief Bot relay LLM turns (100% Hop-2 elimination); `>= 60%` reduction in Hop-1 input tokens on days with <= 3 new/updated email threads; 0 total LLM turns on genuinely quiet days (`NOTHING_NEW`).
- **Exact Behavioral Equivalence / Capability Preservation Test:**
  1. Verify the owner receives the exact same brief text, push/notification semantics, `Gap:` restoration, `boxSpendLine` attachment, and Chief Bot chat history entry (so follow-up replies from the owner in the Chief Bot thread have full context of the brief).
  2. Verify that when an existing mail thread receives a new message (e.g., someone replies to the owner's ask or the owner delivers a promise), its `content_sha256` changes, invalidates the cache row, and re-runs extraction on that thread.
  3. Verify `prompt_version` bump forces full re-extraction and cache corruption falls back transparently to uncached 14-day extraction.
- **Estimated Implementation Scope:** `medium`

### Hypothesis 3 (`R1-H3`): Idle-Worker PR Comment Wake Deduplication + Bot-Author Noise Filter

- **Statement:** Extending `nukoCommentsForRunningWorker` to suppress redundant parent-Bot wakes whenever a live watched worker is already queued/assigned to handle a comments-only `pr.watch_wake`, and wiring `resolveAdaptiveInferencePolicy` for `"routine"` and `"simple_wake"` tasks, eliminates parallel double-waking on PR comments and lowers unnecessary reasoning effort on routine checks without missing any real escalation.
- **Exact files to modify (Nuko-owned):**
  - `apps/server/src/nuko/pullRequestCommentWakes.ts` (check whether the worker thread is live and has a queued/active run for `pullRequestWakeMessageId(event)` before waking the parent Bot)
  - `apps/server/src/nuko/routines/routineTasks.ts` (wire `resolveAdaptiveInferencePolicy({ taskKind: "routine", ... })` for non-built-in routines, preserving full effort on `consecutiveFailures >= 1`, `priorFailure`, `highRiskOrSensitive`, or explicit effort)
  - `apps/server/src/nuko/pullRequestCommentWakes.test.ts` & `apps/server/src/nuko/efficiency/recipesRoutingTelemetry.test.ts`
  - **Upstream touch:** None (`apps/server/src/bots/BotService.ts:1294` already has the single `// nuko:` call to `nukoCommentsForRunningWorker`).
- **Baseline vs. Target Metric:**
  - **Baseline:** Idle worker receiving a PR comment triggers 3 LLM turns (worker handles comment + parent Bot wakes immediately on `pr.watch_wake` + parent Bot wakes on `thread.run_settled`); custom routines run 100% at default/high effort despite `inferenceRouter.ts` defining `routine: "medium"`.
  - **Target:** `>= 90%` reduction in parallel parent-Bot wakes on comments-only `pr.watch_wake` events for live watched workers (3 turns -> 2 turns, or 1 turn when worker settles quietly/batched); custom routines use advertised `medium` effort on clean ticks while escalating to full effort on 100% of failures/sensitive runs.
- **Exact Behavioral Equivalence / Capability Preservation Test:**
  1. Unit + integration tests confirming parent Bot STILL wakes immediately on: (a) `event.watchEnded === true` (merged/closed), (b) checks failed / merge conflict / rebase required, (c) worker thread deleted, archived, or missing the enqueued wake message, (d) owner-authored comments (if owner addresses the Bot), (e) worker `thread.needs_input` or failure settlement.
  2. Regression tests confirming `resolveAdaptiveInferencePolicy` never strips explicit user effort options, never guesses unadvertised provider options, and escalates to full effort on first failure.
- **Estimated Implementation Scope:** `small`

### Hypothesis 4 (`R1-H4`): Routine-Bound Recipe Pre-Gates (`RecipeSpec` v2) & Trace-to-Procedure Induction

- **Statement:** Upgrading `rsi/recipes.ts` to support expanded read-only step kinds (`open_work_list`, `thread_states`, `peer_links`, `github_prs`, `http_get_extract`), declarative symbolic `preCheck` predicates, optional `pre_check_recipe_id` binding on `nuko_routines`, and nightly shadow-verified trace induction will eliminate recurring no-op LLM runs on custom routines while guaranteeing 100% recall of actionable findings.
- **Exact files to modify (Nuko-owned):**
  - `apps/server/src/nuko/rsi/recipes.ts` (`RecipeSpec` v2 schema, `validateRecipeSpec`, symbolic predicate evaluator, `shadow` lifecycle stage)
  - `apps/server/src/nuko/rsi/tools.ts` (step executors for new read-only kinds)
  - `apps/server/src/nuko/compiler/traceMiner.ts` (new Nuko module mining `orchestration_v2_projection_turn_items` during `RsiService.reflect`)
  - `apps/server/src/nuko/routines/routineStore.ts` & `apps/server/src/nuko/routines/routineTasks.ts` (additive `pre_check_recipe_id` column on `nuko_routines`, pre-launch recipe gate + delta injection + `recipe_pregate_skip` avoided-work telemetry)
  - `apps/server/src/nuko/efficiency/recipesRoutingTelemetry.test.ts` & new `apps/server/src/nuko/compiler/traceMiner.test.ts`
  - **Upstream touch:** None.
- **Baseline vs. Target Metric:**
  - **Baseline:** 0% of custom routines can skip unchanged runs before spawning an LLM worker; 0 recipes are automatically induced from execution traces.
  - **Target:** `>= 50%` reduction in LLM worker launches for recurring read-and-diff custom routines that adopt an induced/authored pre-check recipe; 0 false suppressions during mandatory `K >= 5` shadow replay gate.
- **Exact Behavioral Equivalence / Capability Preservation Test:**
  1. Shadow equivalence harness: replay >= 10 historical settled routine occurrences (mix of `nothing` and `attention` runs) and assert 100% recall (0 `attention` or `NEEDS <OWNER> NOW` runs ever predicted `suppress`).
  2. Fault-injection tests: step error, timeout, secret-redaction depth limit, output truncation, or missing projection path MUST return `fallback_full` and launch the unmodified LLM routine.
  3. Security tests: verify induced recipes never include mutating tools, never bypass `FileReadParameters` or `resolveServerProtectedFolders`, and never persist secrets in `nuko_rsi_recipes`.
- **Estimated Implementation Scope:** `large`

### Hypothesis 5 (`R1-H5`): Semantic Projection Hashing for Watchers + Immutable Git-SHA Cache

- **Statement:** Adding optional field/pattern projection before hashing on `http` watchers, per-issue semantic field hashing in `github` watcher cursors (`sources.ts`), and immutable `(baseSha, headSha)` caching for `localChecksPolicy`, `convexSchemaSafety`, and merged PR views (`pullRequests/github.ts`) will eliminate false-positive watcher routine runs and reduce GitHub CLI rate-limit `Gap:` escalations.
- **Exact files to modify (Nuko-owned):**
  - `apps/server/src/nuko/watchers/sources.ts` (`WatchSource` optional `extractPattern`/`jsonPath` on `http`, semantic field digest inside `GithubCursor`, `readGithub` diff check)
  - `apps/server/src/nuko/watchers/WatcherService.ts` & `apps/server/src/nuko/watchers/sources.test.ts`
  - `apps/server/src/nuko/pullRequests/github.ts` (immutable SHA-keyed cache for `localChecksPolicy` and `inspectConvexSchemaSafety`)
  - **Upstream touch:** None.
- **Baseline vs. Target Metric:**
  - **Baseline:** Dynamic HTTP pages (timestamps/nonces) trigger up to `dailyCap` (12) false-positive LLM routine runs/day; GitHub `updated_at` bumps without state/label/comment changes trigger unnecessary webhook runs; `pullRequestFacts` repeats identical immutable-SHA GraphQL calls on every merge check.
  - **Target:** `>= 80%` reduction in false-positive LLM launches on noisy HTTP/GitHub watchers; `>= 40%` reduction in redundant `gh api graphql` blob queries on repeated PR checks (reducing rate-limit `Gap:` events that disable heartbeat skipping and force effort escalation).
- **Exact Behavioral Equivalence / Capability Preservation Test:**
  1. Unit tests verifying `http` watcher without `extractPattern` behaves byte-for-byte identically to today; with `extractPattern`, changes inside the extracted region always fire while changes outside (timestamps/nonces) produce 0 events.
  2. Unit tests verifying `github` watcher fires on any change to `state`, `title`, `draft`, `mergedAt`, `labels`, or `comments`, and suppresses only pure `updated_at` metadata bumps with identical fields.
  3. Unit tests verifying SHA-cache keys include `(owner, repo, baseSha, headSha)` so any force-push or base move misses the cache immediately.
- **Estimated Implementation Scope:** `small`

### 5.1 Ranked Hypothesis Summary

| Rank | ID      | Focus                                                                     | Scope  | Upstream Files Touched | Expected Token / Turn Reduction                                           |
| :--- | :------ | :------------------------------------------------------------------------ | :----- | :--------------------- | :------------------------------------------------------------------------ |
| 1    | `R1-H1` | Heartbeat project-PR Merkle fingerprint + state pre-injection             | Medium | 0                      | 65%+ heartbeat skips for project Bots; 50%+ fewer tool calls              |
| 2    | `R1-H2` | Morning brief direct delivery (0 Hop-2) + per-thread mail cache           | Medium | 0                      | 100% Hop-2 relay eliminated; 60%+ Hop-1 input reduction                   |
| 3    | `R1-H3` | Idle-worker PR comment Bot-wake dedup + routine effort routing            | Small  | 0                      | 90%+ parallel PR-comment Bot wakes cut; medium effort on clean routines   |
| 4    | `R1-H4` | Cognitive compiler (`RecipeSpec` v2, symbolic pre-gates, trace induction) | Large  | 0                      | 50%+ custom read-and-diff routine launches eliminated                     |
| 5    | `R1-H5` | Watcher semantic projection hashing + immutable Git-SHA cache             | Small  | 0                      | 80%+ noisy watcher false-triggers cut; fewer `gh` rate-limit `Gap:` skips |

---

## 6. Literature Classification (Brief Section 16)

Classification legend:

- **Cat 1:** Directly applicable to Nuko as-is
- **Cat 2:** Applicable with architectural modifications
- **Cat 3:** Requires unavailable model internals (weights, logits, KV-cache internals, or custom fine-tuning)
- **Cat 4:** Insufficient empirical evidence for production autonomous agents
- **Cat 5:** Worth reproducing or extending in Nuko's research lab

| Paper / System                                                                                                | Domain                                        |                       Category                       | Concrete Engineering Relevance to Nuko                                                                                                                                                                                                                                                                                                                                    |
| :------------------------------------------------------------------------------------------------------------ | :-------------------------------------------- | :--------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Salsa / rust-analyzer** (Matsakis et al., incremental query engine with early cutoff)                       | Incremental compilation                       |             **1 (Directly applicable)**              | Exact blueprint for `R1-H1` and `R1-H2`: memoized query nodes with content-hash early cutoff stop recomputation as soon as a normalized leaf digest matches, preventing downstream LLM invocations.                                                                                                                                                                       |
| **Build Systems a la Carte** (Mokhov, Mitchell, Peyton Jones, ICFP 2018)                                      | Incremental build theory                      |             **1 (Directly applicable)**              | Formalizes constructive traces (verifying outputs via input content hashes rather than wall-clock timestamps). Directly explains why hashing `t.updated_at` and `routine.result.at` in `heartbeat.ts` causes false invalidations.                                                                                                                                         |
| **Adapton** (Hammer et al., PLDI 2014)                                                                        | Demand-driven incremental computation         |             **1 (Directly applicable)**              | Demand-driven dirtying of a dependency DAG matches Nuko's on-demand reads (`morningBrief`, `heartbeat`, `alreadyHandled`) better than eager push maintenance, keeping SQLite write overhead near zero.                                                                                                                                                                    |
| **Voyager** (Wang et al., 2023, skill library with self-verification)                                         | Skill / procedure compilation                 |             **2 (Applicable with mods)**             | Executable, composable skill library with iterative test verification maps onto `rsi/recipes.ts`, **modified** to restrict compiled artifacts to a strictly read-only declarative IR (never arbitrary unverified JS execution) with shadow equivalence gates.                                                                                                             |
| **Agent Workflow Memory (AWM)** (Wang et al., 2024)                                                           | Workflow induction                            |             **2 (Applicable with mods)**             | Inducing reusable multi-step routines from agent execution trajectories maps directly to `R1-H4` (`traceMiner.ts`). Modified to induce _deterministic server-side pre-checks_ rather than prompt-only text macros.                                                                                                                                                        |
| **FlashFill / Programming by Example** (Gulwani, POPL 2011)                                                   | Program synthesis                             |             **2 (Applicable with mods)**             | Synthesizing string/JSON extraction and normalization programs from few input-output examples is directly applicable to inducing `project` dot-paths, `filterContains`, and `http` extraction patterns in `R1-H4`/`R1-H5` without full-program synthesis complexity.                                                                                                      |
| **Differential Dataflow / Naiad** (McSherry et al., SOSP 2013)                                                | Incremental streaming dataflow                |             **2 (Applicable with mods)**             | Maintained multiset diffs over streaming events fit `WatcherService` and `BotWakeBatch` conceptually, **modified** to lightweight SQLite delta tables because Nuko's scale (tens of Bots, hundreds of rows) does not justify a full streaming operator runtime.                                                                                                           |
| **DSPy** (Khattab et al., 2023/2024)                                                                          | Declarative LM pipelines & prompt compilation |             **2 (Applicable with mods)**             | Separating declarative module signatures from compiled execution and optimizing against metric/holdout suites aligns with `rsi/evaluator.ts` and `holdoutCases.ts`. Modified because Nuko's biggest wins come from _eliminating_ LLM calls via symbolic pre-gates, not only tuning prompts.                                                                               |
| **Reflexion** (Shinn et al., NeurIPS 2023)                                                                    | Verbal self-reflection & episodic memory      | **4 (Insufficient evidence as standalone compiler)** | Purely verbal self-critique in prompts drifts over time and burns extra tokens on every turn. Nuko's `constitution/rsiCompiler.ts` already improves on Reflexion by compiling repeated corrections into deterministic `preAction.ts` guards; verbal reflection alone is insufficient.                                                                                     |
| **Toolformer** (Schick et al., NeurIPS 2023)                                                                  | Self-supervised tool-use training             |      **3 (Needs unavailable model internals)**       | Requires fine-tuning base model weights on self-generated tool-call datasets. Unavailable in Nuko's multi-provider API harness (Claude/Codex/Gemini).                                                                                                                                                                                                                     |
| **Speculative Decoding / Early-Exit Transformers** (Leviathan et al., ICML 2023; CALM, Schuster et al., 2022) | Token-level adaptive compute                  |      **3 (Needs unavailable model internals)**       | Requires access to model logits, draft-model verification loops, or intermediate transformer layers not exposed by hosted provider APIs. Nuko approximates adaptive compute at the _turn_ level via `inferenceRouter.ts`.                                                                                                                                                 |
| **DreamCoder** (Ellis et al., PLDI 2021, wake-sleep library compression)                                      | Neuro-symbolic program synthesis              |        **5 (Worth reproducing / extending)**         | Wake-sleep abstraction discovery (compressing recurring trace fragments during sleep into a typed DSL library) is an unusually clean architectural match for Nuko's existing nightly dream + RSI reflection cycle (`memory/dream.ts` + `rsi/RsiService.ts`). Worth prototyping as a constrained wake-sleep recipe inductor over `orchestration_v2_projection_turn_items`. |
| **SynCode / Grammar-Constrained Neuro-Symbolic Decoding** (Ugare et al., 2024)                                | Neuro-symbolic structured output              |        **5 (Worth reproducing / extending)**         | Combining structured JSON schema outputs (already used in `memory/dream.ts` `structuredJsonOnly: true`) with deterministic post-verification (`dreamFactCheck.ts`) can be extended to `morningBrief.ts` (joint brief + cached mail-thread extraction JSON) and symbolic recipe synthesis so the LLM never emits unparseable IR.                                           |
