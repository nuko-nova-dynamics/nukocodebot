# Nuko Research Lab Ledger

Shared, append-friendly record of baseline telemetry, hypotheses, experiments, capability evaluations, and outcomes. Updated by the Research Coordinator from verified researcher artifacts so no researcher repeats completed investigations.

## Baseline telemetry (2026-12-10, 5:00 PM ET)

### Fleet baseline (Vostro CLIProxyAPI `usage.db`, 14 days through 5:15 PM ET Dec 10, observed via Nico)

- **Daily trajectory (reported 5:00 PM ET Dec 10):** Claude ~3.8B tokens by 5:00 PM ET at ~170K tokens/call, down from ~6.3B and ~232K/call on Dec 4 (full-day Dec 4 peak ~8.5B). Codex flat at ~400M to 500M tokens/day.
- **Measurement note:** For Claude rows in `usage.db`, `cache_read_tokens` and `cached_tokens` record the same figure, so summing both double-counts cache reads (halve the raw cache-read sum). `Total M` is exact. Output share is 0.2% to 0.3% of total volume across the fleet.

#### 14-day fleet volume by machine and model family

| Machine           | Model family   |  Calls | Total (M tok) | Cache write (M) | Uncached input (M) | Output (M) | Avg K/call |
| ----------------- | -------------- | -----: | ------------: | --------------: | -----------------: | ---------: | ---------: |
| `oled-mac`        | `claude-opus`  | 94,873 |        37,639 |             713 |                  4 |       71.6 |     396.7K |
| `hermes-home`     | `claude-opus`  | 81,358 |        23,240 |             463 |                  0 |       79.4 |     285.6K |
| `hopper`          | `claude-opus`  | 25,036 |         7,570 |              84 |                  0 |       15.9 |     302.4K |
| `oldmac`          | `claude-opus`  | 17,861 |         6,611 |             125 |                  1 |       11.6 |     370.1K |
| `buypower`        | `claude-opus`  | 19,075 |         5,936 |              69 |                  0 |       12.7 |     311.2K |
| `oled-mac`        | `gpt-sol`      | 36,668 |         3,915 |               0 |                181 |       13.3 |     106.8K |
| `oled-mac`        | `claude-fable` |  7,018 |         3,661 |              88 |                  0 |        6.3 |     521.7K |
| `hermes-home`     | `gpt-sol`      | 36,945 |         1,568 |               0 |                152 |       10.9 |      42.4K |
| `desktop-289n73b` | `claude-opus`  |  7,549 |         1,444 |              54 |                  3 |        9.7 |     191.3K |
| `buypower`        | `gpt-sol`      |  8,811 |           817 |               0 |                 50 |        3.6 |      92.7K |
| `hopper`          | `gpt-sol`      | 11,900 |           789 |               0 |                 56 |        4.1 |      66.3K |
| `oldmac`          | `gpt-sol`      |  4,961 |           441 |               - |                  - |          - |      88.9K |
| `vostro`          | `claude-opus`  |  1,246 |           426 |               - |                  - |          - |     341.9K |
| `hermes-home`     | `gpt-luna`     | 30,285 |           189 |               - |                  - |          - |       6.2K |
| `hermes-home`     | `gpt-terra`    | 20,212 |            63 |               - |                  - |          - |       3.1K |

Additional smaller slices (14d total M): `claude-fable` elsewhere (`oldmac` 376, `hermes-home` 310, `hopper` 120, `buypower` 54); `gpt-astra` (`oled-mac` 270, `hermes-home` 154); DeepSeek via proxy (`oled-mac` 147, `hermeshome-go` 57, `buypower-go` 12); Sonnet and Haiku each under 100M per machine.

#### 14-day fleet context-size distribution (input + cache read + cache write per call)

| Context bucket | Claude calls | Claude tokens (M) | Claude token share |   GPT calls | GPT tokens (M) | GPT token share |
| -------------- | -----------: | ----------------: | -----------------: | ----------: | -------------: | --------------: |
| `<50K`         |       25,001 |               471 |               0.5% |      93,153 |            445 |            5.1% |
| `50-150K`      |       25,051 |             2,924 |               3.3% |      20,916 |          1,208 |           13.9% |
| `150-300K`     |       86,221 |            19,750 |              22.5% |      32,391 |          3,625 |           41.7% |
| `300-400K`     |       44,200 |            15,323 |              17.4% |       8,754 |          1,521 |           17.5% |
| `400-600K`     |       48,933 |            23,907 |              27.2% |       4,913 |          1,168 |           13.4% |
| `>=600K`       |       34,164 |            25,476 |              29.0% |       1,985 |            727 |            8.4% |
| **Total**      |  **263,570** |        **87,851** |           **100%** | **162,112** |      **8,694** |        **100%** |

Key fleet finding: 56.2% of all Claude tokens (49.38B of 87.85B) come from calls at `>=400K` context (31.5% of calls), and 29.0% come from `>=600K` calls alone.

### Live Bot production baseline (`hermes-home` `statev2.sqlite`, all-time, observed via Nico)

#### `nuko_rsi_telemetry` (3,992 turns)

| Turn kind                                                                                          | Count | Input (M) | Cached (M) | Effective cache share | Output (M) | Avg duration | Compactions | Tool errors |
| -------------------------------------------------------------------------------------------------- | ----: | --------: | ---------: | --------------------: | ---------: | -----------: | ----------: | ----------: |
| `chat` completed                                                                                   | 3,104 |     2,937 |      2,319 |                 79.0% |       3.50 |         23 s |          79 |         245 |
| `worker` completed                                                                                 |   533 |     2,201 |      2,034 |                 92.4% |       8.50 |        290 s |          26 |         974 |
| `routine` completed                                                                                |   324 |       293 |        236 |                 80.5% |       0.85 |         59 s |           0 |          85 |
| Other (`routine` failed 9, `worker` failed 3 / interrupted 3, `chat` failed 11, `dream` 4 at 0.1M) |    30 |         - |          - |                     - |          - |            - |           - |           - |

#### Production RSI, routine, dream, and memory state (`hermes-home`)

- **`nuko_routines` (31 routines), `nuko_routine_runs` since Nov 26 (799 runs):** 372 `nothing-to-report` (46.6%), 311 `needs-attention` (38.9%), 84 `skipped` (10.5%), 29 `failed` (3.6%), 2 `running`, 1 `abandoned`. Nearly half of all routine runs burn full LLM turns (~904K input/turn) to conclude nothing needs attention.
- **`nuko_rsi_recipes` & `recipe_runs`:** **0 rows.** Compiled procedures are completely unused in live production.
- **`nuko_rsi_knowledge`:** **0 rows.**
- **`nuko_rsi_weaknesses` (32 open):** 14 behavior (frequency 1,074, avg severity 2.7), 13 memory (frequency 231, avg severity 2.5), 5 software (frequency 28, avg severity 3.0).
- **`nuko_rsi_avoided_work` (95 rows, all estimated, 0 measured):** `wake_superseded` 70 (~840K tok, $2.10), `routine_dedup` 16 (~240K, $0.48), `wake_coalesced` 9 (~120K, $0.30). Total ~1.2M estimated vs 5.43B observed in telemetry (~0.02%).
- **`nuko_rsi_improvements`:** 4 rows, all at stage `evaluated` (`guarded` risk tier). `nuko_rsi_evaluations`: 8 rows (4 train, 4 holdout, all passed).
- **`nuko_dream_runs`:** 5 runs (Dec 8: 1; Dec 9: 2 reviewing 80 exchanges and 16 worker threads; Dec 10: 2 reviewing 80 and 16).
- **`nuko_memory_cleanup_runs`:** 7 runs (1,226 lines read, 1 removed, 1 failed; 2 entries).

Initial production smoking guns:

1. `>=400K` context calls account for 56.2% of fleet Claude tokens (49.38B / 14d), and `hermes-home` Bot chats sit at only 79.0% cached input (618M uncached/cache-write input tokens!) vs 98.5% on standalone Claude sessions.
2. 46.6% of routine runs (372 / 799) end in `nothing-to-report` at ~904K input tokens/turn and 0 compactions.
3. Worker turns average 4.13M input tokens and 1.83 tool errors per completed turn (974 tool errors across 533 turns).
4. `nuko_rsi_recipes` and `nuko_rsi_knowledge` have 0 rows in production despite existing infrastructure.

### Local buypower baseline (`~/.nuko/userdata/usage-summary-cache-v1.json`, read-only)

Measured across 30 days (2026-11-11 to 2026-12-10, America/New_York):

| Provider and model          | 30d total tokens |  Calls | Avg tokens/call | List-price cost |
| --------------------------- | ---------------: | -----: | --------------: | --------------: |
| `claude:claude-opus-5-5`    |        11,162.6M | 29,876 |          373.6K |       $3,563.45 |
| `claude:claude-fable-5-2`   |         2,554.2M |  4,931 |          518.0K |         $960.50 |
| `antigravity:gemini-4-neon` |           677.5M |  2,566 |          264.0K |         $174.89 |
| `codex:gpt-6.2-sol`         |           261.5M |  1,728 |          151.3K |          $53.74 |
| `claude:claude-opus-4-8`    |           148.3M |    265 |          559.6K |         $101.92 |
| `codex:gpt-6.1-sol`         |            44.2M |    356 |          124.0K |          $11.69 |

Recent daily profile on `buypower`:

| Day (ET)             | Total tokens | Calls | Avg/call | Cache read share | Output tokens | Output/total |
| -------------------- | -----------: | ----: | -------: | ---------------: | ------------: | -----------: |
| 2026-12-06           |       756.5M | 2,454 |   308.3K |            98.8% |         1.65M |        0.22% |
| 2026-12-07           |       388.5M | 1,566 |   248.1K |            98.3% |         1.21M |        0.31% |
| 2026-12-08           |       721.4M | 2,142 |   336.8K |            98.1% |         1.89M |        0.26% |
| 2026-12-09           |     1,283.9M | 4,583 |   280.2K |            98.6% |         3.06M |        0.24% |
| 2026-12-10 (partial) |       372.8M | 1,500 |   248.5K |            98.1% |         1.11M |        0.30% |

Initial observation: input re-reads dominate total volume by more than 300:1 over output tokens (output share 0.22% to 0.31%). Even with 98%+ cache reads, high per-call context (248K to 518K average) and cache-write misses drive the bulk of both token volume and effective economic cost.

## Active phase

- **Phase 1 (completed 2026-12-10 5:14 PM ET):** All 6 Neon researchers completed forensic audits (2,640 lines across `docs/research/reports/r1..r6`), synthesized into [ARCHITECTURE_AUDIT.md](./ARCHITECTURE_AUDIT.md), [LITERATURE.md](./LITERATURE.md), and [BACKLOG.md](./BACKLOG.md).
- **Phase 2 (completed 2026-12-10 7:26 PM ET):** All 6 Cycle 1 experiments (`EXP-001` through `EXP-006`) implemented, independently audited (`6/6 validated` by R6 / Cross-Audit), reviewed through Codex Sol (`gpt-6.2-sol`, high), rebased onto `origin/main` (`d6992ece4e`, PR #601), and opened as separate PRs against `nuko-nova-dynamics/nuko` for Nico's merge check. Zero active-session context caps added; zero instabox hours consumed (`0.00`).
- **Interactive visual report (Cycle 1):** [Nuko Research Lab: Cycle 1 Results and Pareto Frontier](https://handout.nuko-nova-dynamics.workers.dev/nuko-research-lab-cycle-1/slider-thing-pulse-rug) (published via `handout` for Julio).

## Experiment registry

| ID        | Owner   | Title                                                                                                                                                     | Target subsystem                                                                                                                                                                                                                    | Status    | Baseline metric                                                                                                                                                                        | Candidate metric                                                                                                                                                                                                                                                                             | Independent eval & Codex Sol                                                                                          | PR                                                          |
| --------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `EXP-001` | R6      | Scientific eval harness (`evals/nuko/science/`), guardrail hardening & append-only experiment ledger                                                      | `evals/nuko/science/`, `rsi/guardrails.ts`, `rsi/experimentLedger.ts`, `rsi/RsiService.ts`, `rsi/store.ts`, `rsi/telemetry.ts`                                                                                                      | `pr-open` | 0 sealed holdouts; `deltaScore===0` cost-gaming allowed; per-turn 6dp rounding masked $0.0048000->$0.0048003 cost rise; rejected ideas re-proposed                                     | 16/16 SHA-256 sealed (`8ff81307f8...`); deep-frozen snapshots + sealed `caseId` membership; exact unrounded USD gate; `WITHOUT ROWID` append-only ledger + monotonic watermark; zero upstream files (104/104 tests)                                                                          | Cross-Audit R3: `validated`; Codex Sol R1 to R5 verified + R5 caseId/skip checks sealed (`3861f58259`)                | [#607](https://github.com/nuko-nova-dynamics/nuko/pull/607) |
| `EXP-002` | R2 + R5 | MCP `outputSchema` compaction, prefix-stable RSI rule ordering, section-delta updates & warm-cache TTL carry-forward                                      | `McpHttpServer.ts` (1-line `// nuko:`), `botTools/compactSchema.ts`, `rsi/behaviorCurator.ts`, `sessionRules.ts`, `ClaudeAdapterV2.ts`, `IdleCompaction.ts` (1-line `// nuko:`)                                                     | `pr-open` | 71 pre-#601 tools `outputSchema` 145,595 B (67/71 SDK valid); 15 eager 35,199 B; full rules resend; RSI counter flips mutate digest; >=90%-hit TTL dropped                             | `outputSchema` 21,217 B (-85.43%, 72/72 MCP SDK + AJV valid incl. #601 -229 golden lines); 15 eager 6,075 B (-82.74%); `inputSchema` 0 B diff; live Claude section delta (-94% to -98%); 0 digest churn; `startedAt` warm TTL restored                                                       | R6 R2: `validated`; Codex Sol R5: `APPROVED` (`06336b9ba0`, rebased + golden refreshed `15c35d2195`)                  | [#602](https://github.com/nuko-nova-dynamics/nuko/pull/602) |
| `EXP-003` | R1      | Deterministic pre-gates: project-Bot heartbeat skip, cap-safe sent-mail cache, PR-comment wake dedup & watcher semantic digests                           | `routines/heartbeat.ts`, `morningBrief.ts`, `promises/sentMail.ts`, `pullRequestCommentWakes.ts`, `watchers/sources.ts`, `pullRequests/github.ts`, `RoutineService.ts`                                                              | `pr-open` | 0/6 idle project-Bot hours skipped; 100% 14d raw sent-mail re-scan; parallel PR-comment Bot double-wakes; noisy `/issues` `updated_at` triggers; 3x repeat `gh` blob reads             | 6/6 (100%) idle project-Bot hours skipped (uncapped worker SQL, fail-closed); >60% smaller warm Hop-1 mail prompt (Hop-2 `send_to_user` untouched, calendar & `Gap:` safe); PR wakes deduped (fail-open on truncated remarks); 0 noisy watcher/blob repeats                                  | R6 R4: `validated`; Codex Sol R1 to R5 verified + raw+settled `Gap:` check included                                   | [#606](https://github.com/nuko-nova-dynamics/nuko/pull/606) |
| `EXP-004` | R3      | Linked-worker telemetry restoration, active retry livelock detection, stale compaction pruning & zero-side-effect speculative repo prefetch               | `rsi/telemetry.ts`, `workerStallWatch.ts`, `linkedWorkerWatches.ts`, `botCompaction.ts`, `speculativePrep.ts`, `RunExecutionService.ts` (1-line `// nuko:`)                                                                         | `pr-open` | 0/1,440 linked-worker turns logged on `buypower` (6.65B tok); `gpt-sol-latest` $0.00 unpriced; livelocks manual-canceled (646s); 22/22 stale compaction rows; 2 to 4 opening git calls | 100% linked-worker attribution; `gpt-sol-latest` priced ($6.13, provider-qualified precedence); <90s livelock alert (64 KB full hash + Unicode parity + unbounded boundary scan); 0/22 stale rows; 250ms/1,094 B hardened `--numstat -z` prefetch (70/70 tests)                              | R6 R2: `validated` (no-context-caps PASS); Codex Sol R1 to R5+1 verified + final `\n$` fix (`142630c7ec`)             | [#605](https://github.com/nuko-nova-dynamics/nuko/pull/605) |
| `EXP-005` | R4      | Hybrid RRF semantic recall, trivial-turn observe gate, Tier-0 knowledge lookup, 60m dedup alignment & surprise-gated dreaming / Day Review triage         | `rsi/memoryOptimizer.ts`, `memory/turnMemory.ts`, `memory/dream.ts`, `memory/dreamSurprise.ts`, `dayReview/model.ts`, `dayReview/dayReview.ts`, `rsi/knowledge.ts`, `rsi/RsiService.ts`                                             | `pr-open` | Hard paraphrase recall@k 0.00; standalone ack observe skip 0%; 1 to 2 msg correction dream catch 0%; 10d dream 420K tok; mixed 40-thread Day Review baseline                           | Paraphrase/contradiction recall@k 1.00; standalone ack observe skip 100% (prior Bot replies, bare rejections, Eng/Spa corrections 100% kept); 1 to 2 msg catch 100%; 10d dream 116K tok (-72.4%); mixed Day Review -78.2% (148+ tests incl. `graphiti.test.ts`)                              | R6 R2: `validated` (`#578`/`#579`/`#585`/`#593` intact); Codex Sol Final: `APPROVED` (`7dc01232bb`)                   | [#604](https://github.com/nuko-nova-dynamics/nuko/pull/604) |
| `EXP-006` | R1 + R4 | Native Cognitive Compiler v1: parameterized symbolic pre-check recipes, break-even `N*` promoter, server-owned shadow equivalence & measured avoided work | `rsi/recipes.ts`, `rsi/cognitiveCompiler.ts`, `rsi/amortization.ts`, `rsi/store.ts`, `rsi/usageReview.ts`, `rsi/tools.ts`, `rsi/telemetry.ts`, `routines/routineTasks.ts`, `routines/routineStore.ts`, `routines/RoutineService.ts` | `pr-open` | 0 live `nuko_rsi_recipes`; 0 `recipe_runs`; 0 measured avoided-work rows; 24/24 LLM launches in 24-tick routine replay                                                                 | 7/24 LLM launches (70.83% skip rate), 100% actionable recall (5/5), 0.00% false suppression, 100% fault fallback, 340K tok / $1.36 measured avoided work, server-owned `K>=5` shadow gate + atomic adopt-and-bind + PII/secret filtering (70/70 tests, `promptSurface.golden.txt` untouched) | R6 R2: `validated`; Codex Sol R1 to R4 verified + transactional launch recheck & uncapped `project_snapshot` included | [#608](https://github.com/nuko-nova-dynamics/nuko/pull/608) |

## Instabox compute tally

Julio authorized `instabox` as needed at 5:00 PM ET on 2026-12-10. Every box is deleted when its work ends.

| Box ID                    | Purpose | Size | Started (ET) | Deleted (ET) | Box-hours | Status   |
| ------------------------- | ------- | ---- | ------------ | ------------ | --------: | -------- |
| (none spawned in Cycle 1) |         |      |              |              |      0.00 | Complete |

## Rejected and inconclusive archive

Experiments that fail a capability gate, show negligible real economic gain, or produce inconclusive evidence are logged here permanently so future cycles do not rediscover them without new evidence.

| ID                                                     | Owner   | Approach                                                                                                                                     | Verdict    | Evidence summary                                                                                                                                                                                                                                                                                                                                                                                                                                 | Date       |
| ------------------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `R5-H3` / `R2-H5 (active compaction)`                  | R5 / R2 | Active-session context caps, compact-window token budgets, forced active compaction at 250K to 350K, or session restarts due to context size | `rejected` | Permanently prohibited by Julio's standing no-context-caps rule (Dec 3 & Dec 6, confirmed via Nico Dec 10 5:19 PM ET): active context caps stall work. Address long-session growth strictly by reducing unnecessary payload entry (expandable handles, dedup, schema compaction, prefix stability), never by capping or forcing compaction on active sessions.                                                                                   | 2026-12-10 |
| `EXP-003 (Morning Brief Hop-2 direct-delivery bypass)` | R1      | Bypassing Chief Bot `send_to_user` relay via `thread.metadata.update` (`botMessagedAt` + `chatLine`)                                         | `rejected` | Independently rejected by R6 and Codex Sol R1: `nukoBotChain` (`botChain.ts:326`) rejects combining `chatLine` with `botMessagedAt`, metadata-only dispatch writes no visible `send_to_user` chat bubble to Chief Bot's timeline, bypasses `nuko_user_delivery_outbox` 24h push durability, and omits the brief from Chief Bot's transcript for follow-up questions. Reverted per Section 2 (retain original path unless equivalence is proven). | 2026-12-10 |
