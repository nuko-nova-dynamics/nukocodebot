# Nuko Forensic Architecture and Inference Audit

Synthesized from live fleet telemetry (the fleet proxy host CLIProxyAPI `usage.db` and `the memory host` `statev2.sqlite`, reported by the chief Bot on 2026-12-10 at 5:15 PM ET), 30-day local `the local build host` telemetry and transcripts (221 Claude sessions / 35,499 API calls; 97 Codex sessions / 2,587 API calls; 1,440 `orchestration_v2` provider turns), and source code inspection across `apps/server/src/nuko/`, `apps/server/src/mcp/`, `apps/server/src/orchestration-v2/`, and `evals/`.

Full role-level forensic reports live in [docs/research/reports/](./reports/):

- [r1-computational-architecture.md](./reports/r1-computational-architecture.md)
- [r2-context-engineering.md](./reports/r2-context-engineering.md)
- [r3-cognition-allocation.md](./reports/r3-cognition-allocation.md)
- [r4-memory-dreaming-rsi.md](./reports/r4-memory-dreaming-rsi.md)
- [r5-distributed-economics.md](./reports/r5-distributed-economics.md)
- [r6-eval-science-framework.md](./reports/r6-eval-science-framework.md)

## 1. Where tokens and dollars actually go (observed)

### Fleet and local economics

| Scope                                                            | Observed figure                                                                                                                     | Structural cause                                                                                                                                                                                                              |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fleet Claude (14d, the fleet proxy host `usage.db`)              | 87.85B tokens across 263,570 calls; **56.2%** (49.38B) from calls at `>=400K` context; **29.0%** (25.48B) at `>=600K`               | Long active sessions grow linearly (~1,815 tokens/call) without mid-session warm compaction; output is only 0.2% to 0.3% of volume.                                                                                           |
| `the local build host` 30d spend (`usage-summary-cache-v1.json`) | **$4,891.14** API-equivalent across 40,131 priced calls ($4,627.59 Claude = 94.6%, $175.08 Antigravity = 3.6%, $88.47 Codex = 1.8%) | Cache Read = **$2,927.72 (59.86%)**, Cache Write = **$1,177.26 (24.07%)**, Output = **$715.48 (14.63%)**, Uncached Input = **$70.70 (1.45%)**.                                                                                |
| `the local build host` Call 201+ sessions (Claude)               | 45.4% of calls (16,845), median context **540,302 tokens** (p90 857,081), **$2,731.75 (56.5% of Claude spend)**                     | Idle compaction never fires while a session remains continuously active.                                                                                                                                                      |
| `the local build host` Call-1 cold-start prefix                  | Median **90,180 tokens** on Claude (**96,393** on Nuko scratch Bots/workers) vs **37,736** on Codex and **33,525** on Antigravity   | Uncompacted MCP `outputSchema` (**145,595 chars**, 67.4% of Nuko's 216,173-char tool schema surface in `McpHttpServer.ts:1533-1559`), missing `t3-tool-exposure` deferral header on Claude, and 105 KB skill listing.         |
| `the memory host` Bot chats (`statev2.sqlite`)                   | 3,104 completed turns, 2,937M input, **79.0% cached** (618M uncached/cache-write tokens)                                            | Prefix invalidations from mutable RSI strategy sorting (`behaviorCurator.ts:107-153`), full-text rule update injections (`sessionRules.ts:200-203`), and 100%-hit TTL carry-forward drops (`IdleCompaction.ts:108-110`).      |
| `the memory host` routines (`statev2.sqlite`)                    | 799 runs since Nov 26: **372 `nothing-to-report` (46.6%)**; 324 completed turns averaged **904K input tokens/turn**                 | `canSkipUnchangedHeartbeat` returns `false` for all project-owning Bots (`heartbeat.ts:562`); volatile timestamps break hash stability; custom routines have no deterministic pre-check recipe gate.                          |
| `the memory host` workers (`statev2.sqlite`)                     | 533 completed turns, 2,201M input (**4.13M input/turn**), **974 tool errors** (1.83/turn), avg 290s                                 | Active retry livelocks reset wall-clock stall timers (`workerStallWatch.ts:447`); 67.2% of tool turns open with serial read-only orientation; 51.1% of Claude reads and 76.8% of Bash file inspections repeat prior sessions. |
| Compiled procedures & knowledge (`the memory host`)              | `nuko_rsi_recipes`: **0 rows**; `recipe_runs`: **0 rows**; `nuko_rsi_knowledge`: **0 rows**                                         | Recipes can only run inside an open LLM turn via deferred tool `t3_bot_recipe`, lack parameters/symbolic predicates/trace mining, and `turnMemory.ts` never queries `nuko_rsi_knowledge`.                                     |
| Linked-worker telemetry (`the local build host`)                 | `orchestration_v2_projection_provider_turns`: **1,440 turns (6.65B input)**; `nuko_rsi_telemetry`: **0 rows**                       | `resolveOwningBotThreadId` (`rsi/telemetry.ts:806-824`) ignores `thread.linkOrigin.nukoBotThreadId`, silently dropping 79.5% of worker-host threads.                                                                          |

## 2. Execution dependency graph of recurring inference paths

```mermaid
flowchart TD
  T1["Hourly Heartbeat Tick (RoutineService)"] --> G1{"canSkipUnchangedHeartbeat (heartbeat.ts:562)"}
  G1 -- "hasProjects == true -> ALWAYS FALSE" --> H1["LLM Heartbeat Turn (~904K avg input)"]
  G1 -- "Volatile updated_at / routine.result.at" --> H1
  H1 --> R1["Redundant t3_thread_list + t3_environment_links (already queried in SQLite!)"]

  T2["Morning Brief Cron (RoutineService)"] --> M1["Hop 1: Re-scan 14d sentMail (40K chars uncached) + generate brief"]
  M1 --> M2["Hop 2: Wake Chief Bot solely to copy-paste brief into send_to_user (0 marginal value)"]

  T3["PR Comment Event (Watcher / GitHub)"] --> P1{"nukoCommentsForRunningWorker (pullRequestCommentWakes.ts)"}
  P1 -- "Worker idle when comment lands" --> P2["Double wake: Worker + Parent Bot in parallel, then 3rd wake on settlement"]

  T4["Interactive / Bot Turn"] --> TM1["turnMemory.ts:795 observe() BEFORE isTrivialTurnQuery -> Graphiti multi-LLM write"]
  T4 --> TM2["memoryOptimizer.ts:247 drops semantic hits with lexicalRelevance < 0.15"]
  T4 --> TM3["rankAndReconcileMemories called TWICE per turn (turnMemory.ts:1000-1014)"]
  T4 --> PS1["behaviorCurator.ts:107-153 sorts rules by mutable counters -> digest churn -> cache bust"]
  T4 --> TS1["McpHttpServer.ts:1552 sends 145.6KB uncompacted outputSchema on cold start"]

  T5["Nightly Day Review + Dream"] --> D1["dayReview/model.ts sends clean settled threads across up to 12 LLM chunks"]
  T5 --> D2["dream.ts:974 gates only on ownerMessageCount >= 3 (burns 60K on chatter, misses 1-2 msg corrections)"]

  T6["RSI Reflection & Eval Gate"] --> E1["RsiService.ts:1110 ignores rejected/rolled_back history -> re-proposes failed ideas"]
  T6 --> E2["evaluator.ts + guardrails.ts:374 collapse efficiency_score and allow deltaScore == 0 cost-gaming on 2-16 static cases"]
```

## 3. Verified root-cause defect catalog (code-cited)

1. **Evaluation & RSI governance defects (R6, R4):**
   - `apps/server/src/nuko/rsi/evaluator.ts`: mixes `efficiency_score` into `aggregateScore`.
   - `apps/server/src/nuko/rsi/guardrails.ts:374-380`: allows autonomous adoption at `deltaScore === 0` when `COST_METRIC_KEYS` drops, evaluated on only 16 static holdout cases (2 memory cases in `holdoutCases.ts:312-422`).
   - `apps/server/src/nuko/rsi/guardrails.ts`: `PROTECTED_RSI_PATH_PATTERNS` omits `evals/nuko/approval-rules`, `test-signal`, `thread-titles`, `dec7MemoryCorrectionsReplay.test.ts`, and `promptSurfaceGolden.test.ts`.
   - `apps/server/src/nuko/rsi/RsiService.ts:1110-1126`: duplicate proposal detection skips `rejected` and `rolled_back` entries; `reflect()` ignores `weakness.cooldownUntil`.
   - `apps/server/src/nuko/rsi/guardrails.ts` ping-pong check: counts unidirectional Bot messages as ping-pong (27/27 observed rows on `the local build host` have 0 alternations).

2. **Prompt-prefix stability & MCP wire-bloat defects (R2, R5):**
   - `apps/server/src/mcp/McpHttpServer.ts:1533-1559`: `withAdvertisedSchemas` compacts `inputSchema` but leaves `outputSchema` untouched (**145,595 chars / 67.4%** of Nuko's tool schema payload).
   - `apps/server/src/nuko/rsi/behaviorCurator.ts:107-153`: sorts rendered rules by mutable `helpfulCount`/`harmfulCount`/`lastMatchedAt`, churning `nukoSessionRulesDigest` (`sessionRules.ts:191-194`) and forcing Claude process recycles or mid-session rule re-injections.
   - `apps/server/src/nuko/sessionRules.ts:200-203`: `nukoSessionRulesUpdateText` re-emits unchanged rule sections instead of section-level deltas.
   - `apps/server/src/orchestration-v2/IdleCompaction.ts:108-110`: drops `promptCacheTtlMs` on 100% cache-hit turns (where `cacheCreationTokens === 0`), skipping warm compactions and causing TTL-expiry cache writes ($203.53/mo on `the local build host`).
   - `apps/server/src/nuko/memory/turnMemory.ts`: `SESSION_RECALL_DEDUP_TTL_MS` is 20m instead of aligned 60m Claude cache TTL.

3. **Deterministic pre-gate & workflow compilation defects (R1, R3, R4):**
   - `apps/server/src/nuko/routines/heartbeat.ts:562,515,627,724-731`: disables unchanged-state skipping when `hasProjects` is true, hashes volatile `updated_at` and `routine.result.at`, and discards pre-queried `localWorkers` and `peerLinks` before formatting `heartbeatRunText`.
   - `apps/server/src/nuko/routines/RoutineService.ts:1374-1375` and `morningBrief.ts:914-924`: wastes a full Chief Bot relay turn to paste an already-finalized morning brief verbatim; `promises/sentMail.ts:16,24` re-scans 14 days of sent mail daily without content-addressed extraction caching.
   - `apps/server/src/nuko/pullRequestCommentWakes.ts:14-40`: only suppresses parent-Bot wakes when the watched worker already had a running turn, causing parallel double-wakes on idle workers.
   - `apps/server/src/nuko/watchers/sources.ts:145-186,322-364` and `pullRequests/github.ts:337-577`: triggers routine runs on noisy metadata/nonce churn and re-fetches immutable commit-SHA blobs.
   - `apps/server/src/nuko/rsi/recipes.ts`: read-only 4-step manual tool invoked only after an LLM turn already started; cannot pre-gate routine launches or induce recipes from verified traces.

4. **Observability, livelock, and memory/dream defects (R3, R4):**
   - `apps/server/src/nuko/rsi/telemetry.ts:806-824`: `resolveOwningBotThreadId` ignores `thread.linkOrigin.nukoBotThreadId`, dropping all linked-worker telemetry on worker hosts; `FALLBACK_MODEL_RATES` leaves `gpt-sol-latest` unpriced.
   - `apps/server/src/nuko/workerStallWatch.ts:447`: wall-clock silence timer resets on every repeated failing tool call, missing active retry livelocks (7.2% of tool turns repeat failing signatures; 20 cancelled turns averaged 646.1s).
   - `apps/server/src/nuko/botCompaction.ts`: 21 of 22 rows in `nuko_compaction_state` on `the local build host` hold expired unpruned deadlines.
   - `apps/server/src/nuko/rsi/memoryOptimizer.ts:247`: hard-drops semantic recall hits whose `lexicalRelevance < 0.15` before weighting engine priors.
   - `apps/server/src/nuko/memory/turnMemory.ts:795,815,1000-1014`: calls `observe()` before `isTrivialTurnQuery`, invokes `rankAndReconcileMemories` twice per turn, and never queries local `nuko_rsi_knowledge`.
   - `apps/server/src/nuko/memory/dream.ts:974-991` and `dayReview/model.ts:171-245`: fixed message-count gating (`>= 3`) wastes 60K-token dreams on chatter while skipping 1-to-2-message days containing real owner corrections, and sends clean settled threads across up to 12 Day Review LLM chunks.
