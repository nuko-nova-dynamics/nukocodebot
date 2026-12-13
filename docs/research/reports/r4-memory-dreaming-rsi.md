# Researcher 4 Report: Memory, Dreaming, Knowledge Graphs, and Bounded RSI

**Scope:** Nuko Research Lab Phase 1 (Sections 8, 9, 10, 16, and 19)
**Checkout audited:** a local checkout (commit `5444267458`)
**Live systems preserved:** Nightly day review (`#578`), OpenCode tool-free dream (`#579`, `#585`), nightly memory cleanup (`#593`), peer user-activity / already-handled (`#599`/`#600`).

## Executive Summary

Nuko already has strong safety, provenance, and temporal-hygiene infrastructure across memory, dreaming, constitution, and RSI (`dreamFactCheck.ts`, `hygiene.ts`, `scope.ts`, `constitution/lineage.ts`, `standingGuard.ts`, `rsi/guardrails.ts`, `nightlyCleanup/`). Its current inference waste and learning ceilings do not come from missing safety checks. They come from five structural bottlenecks found in this audit:

1. **Unconditional multi-engine fan-out paired with a lexical-only post-filter.** On every interactive turn, `makeTurnMemory` (`apps/server/src/nuko/memory/turnMemory.ts`) queries Hindsight, Graphiti, and Honcho over HTTP, then runs `rankAndReconcileMemories` (`apps/server/src/nuko/rsi/memoryOptimizer.ts`), which hard-drops candidates with `lexicalRelevance < 0.15` before weighting engine rank. Zero-lexical-overlap semantic hits are silently discarded, while `observe` still pushes trivial owner acknowledgements to Graphiti (triggering multiple model calls per episode).
2. **Prose-first storage across all knowledge modalities.** Typed facts, causal transitions, owner preferences, and repeatable multi-step procedures are flattened into natural-language strings across Hindsight, Graphiti, `preferences.md`, and `RsiBehaviorPolicy`. Meanwhile, Nuko's existing structured stores (`nuko_rsi_knowledge` and `nuko_rsi_recipes`) are disconnected from automatic turn recall and procedural graduation.
3. **Count-gated dreaming and unfiltered full-thread day review.** `dreamLaunchParts` (`apps/server/src/nuko/memory/dream.ts`) triggers a full tool-free dream (up to 60,000 tokens) plus an interactive Bot wake turn whenever `ownerMessageCount >= 3`, even if all 3 messages are trivial acknowledgements (`"ok"`, `"thanks"`). Conversely, a quiet day with 2 high-signal owner corrections is skipped. Upstream of dreaming, `planDayReviewChunks` (`apps/server/src/nuko/dayReview/model.ts`) sends every clean, settled, zero-error thread to the LLM at full excerpt budget whenever total volume fits inside 12 chunks (up to 720,000 input chars per night).
4. **Cross-engine drift.** Nightly memory cleanup (`#593`) cleans Hindsight only (`GRAPHITI_NOT_CLEANED` in `apps/server/src/nuko/memory/nightlyCleanup/stage.ts:64`) and deduplicates only exact whitespace-normalized claims, leaving Graphiti stale facts and near-duplicate paraphrases accumulating.
5. **Amnesic, ROI-blind RSI with a cost-gaming gate loophole.** `RsiService.proposeImprovement` (`apps/server/src/nuko/rsi/RsiService.ts:1110-1126`) checks duplicates only against active stages, ignoring `rejected` and `rolled_back` history. `computeWeaknessPriority` (`apps/server/src/nuko/rsi/store.ts:709-720`) ignores token/USD spend, while `readFleetUsageReview` (`apps/server/src/nuko/rsi/usageReview.ts`) never feeds the RSI queue. Most critically, `checkRsiAdoptionGate` (`apps/server/src/nuko/rsi/guardrails.ts:374-380`) permits autonomous adoption when `deltaScore === 0` if `injectedChars` drops, evaluated on a 2-case static memory holdout (`holdoutCases.ts:312-422`), creating a direct path to mistake reduced retrieval for improved efficiency.

**Top 5 Ranked Falsifiable Hypotheses:**

- **R4-H1 (Rank 1, Medium):** Hybrid semantic-preserving recall fusion + local `nuko_rsi_knowledge` Tier-0 lookup + trivial-turn `observe` gate + capability-floor holdout expansion.
- **R4-H2 (Rank 2, Medium):** Deterministic surprise/novelty-gated tiered dreaming (Skip / Micro-Dream / Full Dream) + Day Review signal triage with stratified audit sampling.
- **R4-H3 (Rank 3, Small-Medium):** Append-only rejected-experiment ledger + ROI-ranked efficiency backlog wired to `usageReview.ts` + closure of the `deltaScore === 0` cost-only adoption loophole.
- **R4-H4 (Rank 4, Medium):** Executable procedural graduation (compiling repeated prose rules and checks into trigger-indexed `nuko_rsi_recipes` and `standingGuard` rules).
- **R4-H5 (Rank 5, Large):** Incremental local bitemporal/causal knowledge graph overlay + cross-engine Graphiti cleanup parity.

---

## 1. Forensic Audit of Memory, Dreaming, Day Review, Nightly Cleanup, and RSI

### 1.1 Turn Recall and Observation Pipeline

**Files inspected:**

- `apps/server/src/nuko/memory/turnMemory.ts`
- `apps/server/src/nuko/memory/BotMemory.ts`
- `apps/server/src/nuko/memory/engines.ts`
- `apps/server/src/nuko/memory/hindsight.ts`
- `apps/server/src/nuko/memory/graphiti.ts`
- `apps/server/src/nuko/memory/honcho.ts`
- `apps/server/src/nuko/memory/contentHashes.ts`
- `apps/server/src/nuko/memory/expiries.ts`
- `apps/server/src/nuko/memory/corrections.ts`
- `apps/server/src/nuko/memory/hygiene.ts`
- `apps/server/src/nuko/memory/scope.ts`

#### Exact Execution Path on Every Turn

When a Bot receives a message, `nukoPrepareTurnPrompt` (`turnMemory.ts:1445-1653`) calls `withBotMemory` (`turnMemory.ts:768-1154`):

1. **Background observation (`observe`, `turnMemory.ts:747-766`):** Fires on every owner-typed message (`typedByJulio`), excluding only pre-compaction flushes and `/compact|/clear|/new`. It builds a 2-line exchange (prior Bot reply + owner message) via `exchange()` (`turnMemory.ts:574-588`) and fans out concurrently to `graphiti.observe` and `honcho.observe`. Steered messages follow the same path via `makeSteerObserver` (`turnMemory.ts:1164-1196`).
2. **Query shaping and trivial gate (`turnMemory.ts:175-254, 808-817`):** `recallWords()` strips wake envelopes, links, citations, and UUIDs, then slices to `TURN_QUERY_CHARS = 200` (`turnMemory.ts:121`) to keep Hindsight's reranker inside latency budgets. `isTrivialTurnQuery()` (`turnMemory.ts:196-250`) skips recall for ~45 short acknowledgements (`"ok"`, `"thanks"`, `"lgtm"`, `"dale"`, etc.).
3. **Engine fan-out (`turnMemory.ts:820-841`):** Non-trivial turns query all configured engines concurrently under `TURN_BUDGETS` (`turnMemory.ts:100-116`, each `timeoutMs: 5_000`, `concurrency: 4`):
   - **Hindsight:** `maxTokens: 250` per bank across `own` and `shared` (`hindsight.ts:283-289`), requesting `prefer_observations: true` plus `source_facts: { max_tokens: 4_096 }`.
   - **Graphiti:** `limit: 5` per group across `nuko-bot-<id>` and `nuko-shared` (`graphiti.ts:266-358`).
   - **Honcho:** `limit: 5`, `julioTurnsOnly: true` (`honcho.ts:87-120, 186`).
4. **Cross-engine merge and staleness/supersession (`engines.ts:399-566`, `turnMemory.ts:843-978`):** `buildEndedSuppressor` suppresses active lines whose fact/scope matches an ended record from another engine; `buildSupersededResolver` suppresses older pending-state claims when a newer completed-state claim exists.
5. **RSI optimization and prompt framing (`turnMemory.ts:367-524, 982-1068`):** When `RsiService` is active, `appendRecall` routes non-Honcho candidates through `rankAndReconcileMemories` (`memoryOptimizer.ts:210-363`) under `DEFAULT_RSI_MEMORY_POLICY` (`promptBudgetChars: 1_600`, `aboutJulioBudgetChars: 800`, `maxLines: 12`, `minRelevanceScore: 0.15`, `packages/contracts/src/nuko/rsi.ts:252-262`). `sessionRecallCache` (`turnMemory.ts:626-689`, TTL 20 min, max 128 lines/session) suppresses lines already injected in the active provider session.

#### Audited Inefficiencies and Capability Risks in Turn Memory

| Finding                                                                                        | Exact Location                                                       | Mechanism and Cost/Capability Impact                                                                                                                                                                                                                                                                                                                                                                                                         |
| :--------------------------------------------------------------------------------------------- | :------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1.1: Lexical hard-filter drops semantic hits**                                              | `memoryOptimizer.ts:242-250`                                         | `computeLexicalRelevance` (`memoryOptimizer.ts:96-132`) computes pure token/4-char-prefix overlap. Line 247 drops any candidate with `lexicalRelevance < policy.minRelevanceScore` (`0.15`) _before_ `rankPrior` (`0.15` weight) is applied. A genuine semantic match from Hindsight/Graphiti embeddings using synonyms (e.g., query `"cutover checklist"` vs memory `"production rollout procedure"`) scores `0.0` and is silently dropped. |
| **F1.2: Trivial acknowledgements burn Graphiti LLM calls**                                     | `turnMemory.ts:192-195, 747-766, 795`; `graphiti.ts:98-103, 395-420` | `observe` executes at `turnMemory.ts:795` _before_ `isTrivialTurnQuery` at line 815. Every `"ok"` / `"thanks"` turn pushes the previous Bot reply (up to `4_000` chars) and owner ack into Graphiti's outbox, where Graphiti runs "several model calls" per episode (`graphiti.ts:98`, `WRITE_TIMEOUT_MS = 300_000`).                                                                                                                        |
| **F1.3: Session dedup runs after HTTP fan-out, and `emitFullFallback` computes ranking twice** | `turnMemory.ts:626-689, 829-841, 932-952, 1000-1014`                 | `wakeCache` (`turnMemory.ts:616-623`) caches only `isWake` turns. Interactive turns always hit all 3 engines over HTTP even when every returned line is already in `sessionRecallCache` and gets discarded locally. Then `emitFullFallback` re-runs `appendRecall` and `rankAndReconcileMemories` a second time unconditionally on every turn when `session.onFullPrompt` is present.                                                        |
| **F1.4: Double Hindsight recall on observation provenance truncation**                         | `hindsight.ts:291-372`                                               | When `source_facts_truncated === true` or any observation lacks a resolved `source_fact_id`, `recallEachBank` issues a second Hindsight `POST /recall` (`prefer_observations: false, types: ["world", "experience"]`) inside the same 5s turn deadline, doubling reranker load during peak memory density.                                                                                                                                   |
| **F1.5: Write-time redundant search overhead**                                                 | `BotMemory.ts:621-634`; `graphiti.ts:456-504`                        | Every non-`saveId` Hindsight save forks `retireInBank`, which runs a `1_000`-token Hindsight recall (`hindsight.ts:594`) just to retire identical-wording older facts. On Graphiti, even when `nuko_memory_content_hashes` (`contentHashes.ts:80`) finds an exact local hash hit, `graphiti.ts:460-467` performs a live `v1/search` (`limit: 10`, 5s timeout) to confirm the fact was not invalidated server-side.                           |
| **F1.6: Circular lexical oracle in live replay capture**                                       | `turnMemory.ts:1015-1053`; `RsiService.ts:2788-2812`                 | Live memory eval cases (`recall_miss` / noisy recall) compute ground-truth `expectedIncludedIds` by running `rankAndReconcileMemories` under `DEFAULT_RSI_MEMORY_POLICY`. Because the oracle itself uses lexical-only filtering, any improved semantic retriever that surfaces paraphrase hits is penalized on live replay cases.                                                                                                            |
| **F1.7: Linear in-memory and SQLite expiry scans**                                             | `expiries.ts:17, 135-143, 248-271`                                   | `nuko_memory_expiries` loads all rows into an array `entries` and performs linear `entries.find` (with `nearDuplicate` fallback) on every recalled match, plus full scope `SELECT` inside every `recordMemoryExpiry` transaction.                                                                                                                                                                                                            |
| **F1.8: Structured knowledge store invisible to turn recall**                                  | `rsi/knowledge.ts:613-673`; `turnMemory.ts`                          | `nuko_rsi_knowledge` stores versioned, confidence-decayed, contradiction-checked facts with BM25 search (`scoreKnowledgeMatch`), yet `turnMemory.ts` never reads it. Bots must spend a full tool-call turn invoking `t3_bot_knowledge(action="search")` to access stored structured knowledge.                                                                                                                                               |

### 1.2 Nightly Pipeline: Day Review (#578), Nightly Cleanup (#593), and Dream (#579, #585)

**Files inspected:**

- `apps/server/src/nuko/routines/routineTasks.ts`
- `apps/server/src/nuko/dayReview/dayReview.ts`, `collector.ts`, `findings.ts`, `model.ts`, `routine.ts`
- `apps/server/src/nuko/memory/nightlyCleanup/detect.ts`, `routine.ts`, `stage.ts`
- `apps/server/src/nuko/memory/dream.ts`, `dreamFactCheck.ts`
- `apps/server/src/nuko/rsi/dreamIntegration.ts`
- `apps/server/src/nuko/constitution/selfPlay.ts`

#### Exact Nightly Execution Sequence

In `routineTasks.ts:729-775`, a dream routine occurrence executes three stages serially inside `dreamLaunchParts`:

1. **Stage 1: Day Review (`dayReview/routine.ts:146-266` -> `dayReview.ts:610-673`, cap `STAGE_TIMEOUT_MS = 5 min`, `DAY_REVIEW_TIME_CAP_MS = 270_000 ms`).** Runs first and unconditionally (even if the dream later skips, `dream.ts:926`), so findings and resolved PRs are recorded nightly.
   - Collects up to `DAY_REVIEW_MAX_THREADS_PER_MACHINE = 400` local threads (`collector.ts:29`) and linked machine threads (up to `LINKED_LIST_PAGES = 6` pages, `LINKED_DETAIL_READS = 80` full reads x 2 RPC calls `start`+`end` = up to 160 peer RPCs per linked machine, `collector.ts:31-32, 656-669`).
   - Computes zero-LLM `mechanicalFindings` (`findings.ts:277-329`).
   - Packs threads into LLM chunks via `planDayReviewChunks` (`model.ts:186-245`): `DAY_REVIEW_DEFAULT_CHUNK_CHARS = 60_000`, `DAY_REVIEW_DEFAULT_MAX_CHUNKS = 12`, `DAY_REVIEW_MODEL_CONCURRENCY = 3`, clamped to `low` reasoning (`clampDayReviewModel`, `model.ts:299-317`).
   - Delivers findings to `nuko_rsi_weaknesses` (`dayReview.ts:550-595`) with fingerprint `day_review:${finding.kind}`.
2. **Stage 2: Nightly Memory Cleanup (`nightlyCleanup/routine.ts:169-256` -> `stage.ts:294-974`, cap `CLEANUP_TIME_CAP_MS = 2 min`, `OUTER_GUARD_MS = 60s`).** Runs via `Effect.tap` right after Day Review (`routineTasks.ts:762-770`), zero LLM calls.
   - Reads up to `CLEANUP_LINES_PER_MEMORY = 1_000` Hindsight lines per non-excluded Bot and shared bank (`CLEANUP_PER_BOT_CAP = 20`, `CLEANUP_GLOBAL_CAP = 60`).
   - Retires lines only for three strict deterministic reasons (`detect.ts:42`): `until-passed`, `day-review` (exact whole-claim pending PR settled in recent 7 day reviews), and `duplicate` (exact whitespace-normalized duplicate with identical scope and known expiry).
   - Runs up to `CLEANUP_MAX_ROUNDS = 5` follow-up Hindsight searches per removed claim (`stage.ts:59, 755-795`).
3. **Stage 3: Tool-Free Dream Worker + Bot Wake Turn (`dream.ts:868-1121`, `dreamFactCheck.ts:415-777`).**
   - Enforces provider isolation (`claude` or `opencode`, `dream.ts:852-862`, skipping Claude if managed hooks are active).
   - Checks activity gate: `ownerMessageCount < minOwnerMessages` (`DREAM_MIN_JULIO_MESSAGES = 3`, `dream.ts:54, 642, 974-991`).
   - If passed: builds `DreamSnapshot` (`readDreamRsiContext`, `readBotCopyFiles` with `preferences.md` up to `4_000` chars and up to 20 active notes, settled `openWork`, `runDreamSelfPlay` which can boot an Instabox VM if `NUKO_SELF_PLAY_INSTABOX_SNAPSHOT` is set, and `dayReviewSection` up to `4_000` chars).
   - Launches tool-free dream LLM (budget `DEFAULT_RSI_DREAM_POLICY.maxTokenBudgetPerDream = 60_000`, `DREAM_TOTAL_EXCHANGE_CHARS = 24_000`, `DREAM_MAX_EXCHANGES = 40`).
   - On completion, `verifyDreamReplyAtSettlement` (`dream.ts:1042-1121`) runs deterministic `parseDreamProposals` (`dreamFactCheck.ts:415-641`) checking verbatim quotes, declarative mood, number/path/URL grounding (ignoring cited message index per `#585`), secret/negative-tool bans, and anti-loop fingerprint suppression.
   - If any item survives, `formatVerifiedDreamSummary` (`dreamFactCheck.ts:654-777`, up to `24_000` chars) wakes the primary interactive Bot (typically Opus) for a second full LLM turn to review and apply updates under the 25% cumulative shrink guard (`dream.ts:1228-1458`).

#### Audited Inefficiencies in Nightly Pipeline

| Finding                                                                                         | Exact Location                                                                 | Mechanism and Waste / Learning Defect                                                                                                                                                                                                                                                                                                                                                                                                     |
| :---------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F2.1: Day Review LLM reads clean, settled, low-signal threads**                               | `dayReview/model.ts:171-245`                                                   | `needsReview(thread)` (`model.ts:171-178`) only sorts threads when chunks overflow `maxChunks = 12` at the shortest excerpt level (`model.ts:238`). On normal days (<= 12 chunks), every routine, zero-error, settled thread with no owner messages is serialized at full excerpt level (`brief: 1_500`, `report: 2_000`) and sent to the LLM, repeating up to `6_000` chars of `standingRules` in every chunk call (`model.ts:35, 286`). |
| **F2.2: Count-only dream gate triggers on trivial chatter and misses high-surprise quiet days** | `memory/dream.ts:54, 308-320, 642, 974-991`                                    | `isAttestedDreamOwnerMessage` filters only empty text and `/compact`. Three `"ok"`/`"thanks"` messages pass the gate and trigger `readDreamRsiContext`, `runDreamSelfPlay`, a full dream LLM run, and potentially a Bot wake turn. Conversely, a day with 2 explicit owner corrections is skipped.                                                                                                                                        |
| **F2.3: Blunt `evaluateDreamEffectiveness` throttle hurts learning quality**                    | `rsi/dreamIntegration.ts:645-677`                                              | When 3 completed dreams have `totalApplied === 0`, RSI recommends raising `minOwnerMessages` to `5` and `repeatCooldownHours` to `120`. Raising message count suppresses learning on low-volume high-correction days without stopping dreams on 6-message routine days.                                                                                                                                                                   |
| **F2.4: Anti-loop suppression runs post-hoc and misses paraphrases**                            | `memory/dreamFactCheck.ts:163-202, 479-631`; `rsi/dreamIntegration.ts:315-331` | `recentFingerprints` (`repeatCooldownHours: 72`) is never shown to the dream prompt as "already proposed / on cooldown". The dream LLM spends output tokens generating repeat proposals that `parseDreamProposals` discards afterward, and minor rewording defeats the exact-prefix fingerprint (`dreamProposalFingerprint`).                                                                                                             |
| **F2.5: Unchanged `preferences.md` and 20 note previews re-sent every night**                   | `memory/dream.ts:676-688, 755-798`                                             | Every dream includes full `preferences.md` (up to `4_000` chars) and 20 note previews regardless of whether any exchange in the window touches those topics or whether files changed since the last dream.                                                                                                                                                                                                                                |
| **F2.6: Nightly cleanup leaves Graphiti stale and ignores near-duplicates**                     | `nightlyCleanup/stage.ts:64, 421-422`; `nightlyCleanup/detect.ts:188-210`      | `nightlyCleanup` cleans Hindsight only (`GRAPHITI_NOT_CLEANED`) and retires only exact whitespace-equal duplicates. Near-duplicate paraphrases and expired Graphiti facts remain active in Graphiti, forcing every turn recall to filter them repeatedly in `engines.ts` and `memoryOptimizer.ts`.                                                                                                                                        |
| **F2.7: Coarse Day Review weakness fingerprinting collapses distinct bugs**                     | `dayReview/dayReview.ts:570`; `rsi/store.ts:763-766`                           | All `standing_rule_broken` findings across different rules, machines, and repos share one fingerprint (`day_review:standing_rule_broken`), smashing unrelated evidence into a single 3,800-char string and preventing per-rule tracking or targeted fixes.                                                                                                                                                                                |

### 1.3 RSI and Constitution Subsystems

**Files inspected:**

- `apps/server/src/nuko/rsi/RsiService.ts`, `store.ts`, `guardrails.ts`, `telemetry.ts`, `evaluator.ts`, `holdoutCases.ts`, `liveReplay.ts`, `memoryOptimizer.ts`, `behaviorCurator.ts`, `knowledge.ts`, `recipes.ts`, `usageReview.ts`, `tools.ts`
- `apps/server/src/nuko/constitution/lineage.ts`, `standingGuard.ts`, `verifyEffect.ts`, `rsiCompiler.ts`, `selfPlay.ts`
- `apps/server/src/nuko/sessionRules.ts`
- `packages/contracts/src/nuko/rsi.ts`

#### Audited Structural Gaps in RSI and Constitution

| Finding                                                                      | Exact Location                                                                                                           | Mechanism and Impact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :--------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F3.1: No rejected-experiment memory (repeated hypothesis rediscovery)**    | `RsiService.ts:1110-1126, 1220-1279`; `dreamIntegration.ts:483-496`                                                      | `proposeImprovement` checks `activeDuplicate` only against `hypothesized`, `experimenting`, `evaluated`, and `verified`. Once rejected or rolled back, `reflect()` (which uses hardcoded titles and never checks `weakness.cooldownUntil`) re-proposes the exact same tuning patch on the next cycle. `persistDreamSettlement` deduplicates only by exact `title` string, so rephrased dream hypotheses loop indefinitely.                                                                                                                           |
| **F3.2: `deltaScore === 0` cost-gaming loophole on tiny holdout suite**      | `guardrails.ts:250-290, 374-380`; `holdoutCases.ts:210-639`                                                              | `checkRsiAdoptionGate` auto-adopts an `auto_safe` proposal with `deltaScore === 0` if _any_ key in `COST_METRIC_KEYS` (including `injectedChars` or `memory_avg_injected_chars`) decreased. `MEMORY_BENCHMARK_CASES` has only 2 holdout cases (`mem-holdout-multi-engine-budget`, `mem-holdout-expiry-contradiction`), neither testing paraphrase recall, ambiguity, or long-horizon retention. A budget cut that hurts hard real-world recall can score `deltaScore === 0` on 2 simple cases and auto-adopt.                                        |
| **F3.3: Weakness priority ignores spend and ROI**                            | `rsi/store.ts:709-720`; `rsi/usageReview.ts:77-186`                                                                      | `computeWeaknessPriority` scores `severity * log2(2 + frequency) * DOMAIN_WEIGHTS[domain] * (0.6 ^ failureCount)`. It has no term for USD/token impact or expected savings. Meanwhile `readFleetUsageReview` computes exact spend by bot, trigger, model, and routine (`usageReview.ts:192-561`) and generates 6 actionable efficiency suggestions, none of which write to `nuko_rsi_weaknesses` or `nuko_rsi_improvements`.                                                                                                                         |
| **F3.4: Dreaming holdout eval tests parser mechanics, not learning quality** | `evaluator.ts:288-350`; `holdoutCases.ts:426-639`                                                                        | `evaluateDreamingDomain` runs only `parseDreamProposals` against 2 static holdout JSON strings. It never measures whether a dream policy actually retains durable facts, catches contradictions, or avoids false skips on noisy vs high-surprise transcripts.                                                                                                                                                                                                                                                                                        |
| **F3.5: Disconnected procedural execution layers**                           | `rsi/behaviorCurator.ts:137-153`; `rsi/recipes.ts:27-64`; `constitution/rsiCompiler.ts:106-107`; `sessionRules.ts:73-88` | `constitution/rsiCompiler.ts` compiles repeated owner corrections (2x -> `block_and_tombstone`, 3x -> `hard_guard`) into zero-token deterministic checks (`standingGuard.ts`), and `verifyEffect.ts` enforces deterministic post-launch checks (`instabox`). Yet `behaviorCurator.ts` injects verified strategies as prose bullets into every session prompt (`maxTotalStrategyChars: 1_800`), and `nuko_rsi_recipes` supports only 4 read-only step kinds with manual invocation and no automatic graduation from repeated routine/memory patterns. |
| **F3.6: Single-item offline reconcile daemon**                               | `RsiService.ts:2474-2523, 2987-2998`                                                                                     | The 5-minute daemon evaluates at most 1 queued non-software `hypothesized` item per bot per cycle and stops at `evaluated` (waiting for a Bot heartbeat prompt at `RsiService.ts:2662-2665` to spawn a verifier). It does not run telemetry-driven efficiency discovery or cross-bot transfer of verified improvements.                                                                                                                                                                                                                              |

### 1.4 Compatibility Surface with Live Systems

Any Phase 2/3 implementation must preserve these audited invariants:

- **Nightly Day Review (`#578`):** `dayReview` remains the dream's first stage and always runs (or replays its saved `occurrence_id` record) even when the dream skips, keeping `nuko_day_reviews.resolved_json` populated for `#593` and staying under `STAGE_TIMEOUT_MS = 5 min`.
- **OpenCode Tool-Free Dream (`#579`, `#585`):** `nukoDreamIsolation` (`dream.ts:854-862`) continues supporting both `claude` and `opencode` tool-free sessions; `withoutCitedIndices` (`dreamFactCheck.ts:238-247`) continues exempting a claim's own closing `(Julio, message [n])` citation from number grounding (a hardcoded literal in the grounding regex, not the configured owner name); the 25% cumulative shrink guard (`dream.ts:1228-1458`) remains intact.
- **Nightly Memory Cleanup (`#593`):** Hindsight curation remains read-back confirmed, write-ahead logged, capped (`20`/`60`), reversible via Undo, and excluded (`exclusions.ts`). Extending cleanup to Graphiti (R4-H5) must be additive behind the same write-ahead log and Undo contract.
- **Already-Handled (`#599`/`#600`):** `apps/server/src/nuko/alreadyHandled/` (peer user-activity collector and external session scanner) uses read-only peer tools and masking; no change to memory, dayReview, or RSI may alter its schemas, masking, or peer RPC contract.

---

## 2. Multi-Modal Memory Representation & Incremental Knowledge Graph Design (Sections 8 & 9)

### 2.1 Core Principle: Representation Matches Access Pattern

Today Nuko treats nearly all learned information as flat prose lines recalled into a `1_600`-character turn block (`turnMemory.ts:97`) or injected into `preferences.md` / `RsiBehaviorPolicy` (`sessionRules.ts:40-88`). That forces the model to spend hundreds of tokens per turn re-reading settled facts and multi-step procedures while still risking loss of exact parameters, scope boundaries, or causal lineage.

A multi-modal architecture separates storage and serving across seven distinct memory types without losing full semantic fallback:

| Memory Modality                             | What Belongs Here                                                                                                                                                                                                            | Canonical Store (Existing + Additive Extension)                                                                                                            | Turn-Time Serving Form                                                                                                                                           | Token Footprint                                         |
| :------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------ |
| **1. Working Memory**                       | Active turn goal, current thread state, standing intents (`IntentService`), `sessionRecallCache`, pending tool observations                                                                                                  | In-memory + `orchestration_v2_projection_*` + `nuko_standing_intents`                                                                                      | Active session context only; cleared on compaction/slash commands                                                                                                | Dynamic; deduped per `(thread, sessionKey, generation)` |
| **2. Episodic Memory**                      | Dated conversations, incident timelines, what happened on a specific run or day                                                                                                                                              | Hindsight `experience` bank + Graphiti `message` episodes                                                                                                  | Recalled on demand when query asks about history, incidents, or prior sessions                                                                                   | Bounded (`<= 2` lines unless explicit `t3_bot_recall`)  |
| **3. Semantic Typed Facts**                 | Scoped key-value / entity-attribute truths (e.g., `service=ExampleAuth, account=alice@example.com -> profile=alice@example.com`, `Postgres.primary = pg-prod-02`, TTLs, machine roles)                                       | Local SQLite `nuko_rsi_knowledge` (extended with typed `fact_kind`, `entity_key`, `attribute_key`, `scope_json`, FTS5 index) synced with Hindsight `world` | Compact canonical line: `[Fact] entity.attr = value (scope, conf, verified YYYY-MM-DD)`                                                                          | ~60-110 chars per fact; exact lookup in `<5 ms`         |
| **4. Temporal & Causal KG (Section 8)**     | Entity-relation-entity edges with bitemporal intervals (`valid_from`, `valid_to`, `ingested_at`, `invalidated_at`) and typed causal/supersession links (`CAUSED_BY`, `SUPERSEDES`, `CONTRADICTS`, `REQUIRES`, `REPLACED_BY`) | Local SQLite `nuko_kg_nodes` + `nuko_kg_edges` incremental overlay synchronized with Graphiti episodes                                                     | 1-to-2 hop traversed subgraph rendered as compact arrow chains only when causal/historical/multi-hop query cues match                                            | ~120-250 chars per chain; zero LLM cost at query time   |
| **5. Procedural Memory & Executable Rules** | Multi-step read/verify workflows, recurring status checks, learned operational constraints                                                                                                                                   | `nuko_rsi_recipes` (declarative step specs + snapshot diffing) + `constitution/standingGuard.ts` / `preAction.ts` (deterministic guards)                   | **Trigger-indexed pointer** (`[Recipe rcp-xxx: trigger="deploy status, release check"]`), NOT full prose instructions; guards enforce silently at tool call time | ~50 chars pointer vs 400-1,800 chars prose              |
| **6. Owner Model**                          | Cross-bot preferences, communication style, recurring owner habits                                                                                                                                                           | Honcho (`julioTurnsOnly: true`)                                                                                                                            | `About <owner>:` section (`aboutJulioBudgetChars: 800`), owner turns only                                                                                        | Unchanged                                               |
| **7. Constitutional / Attested Rules**      | Owner-attested `preferences.md`, attested shared rules, tombstones, signed worker lineage bundles                                                                                                                            | `constitution/store.ts` + `lineage.ts` (HMAC-SHA256)                                                                                                       | Highest-authority session channel (`renderBotAuthorityBlock` / `renderWorkerLineageBlock`); never downgraded to untrusted recall                                 | Stable prefix (high prompt-cache hit rate)              |

### 2.2 Write-Time Representation Router (Zero Hot-Path LLM Calls)

When a fact enters via `BotMemory.remember`, `BotMemory.share`, `reconcileOwnerMemoryCorrection`, `dreamFactCheck`, or `t3_bot_knowledge`:

1. **Deterministic Classifier (`classifyMemoryModality`):** Uses Nuko's existing parsers (`parseScopedMemory`, `extractKeyValue` in `knowledge.ts:365-397`, `isStatusLine` in `hygiene.ts:349-375`, `isCompletedStateClaim`/`isPendingStateClaim` in `stateTransition.ts`, and procedural step markers like numbered steps or repeated tool sequences):
   - **Key-value / scoped service-account-machine binding** -> Write to `nuko_rsi_knowledge` (typed fact) + local KG edge (`entity -[attribute]-> value`, closing any prior edge on contradiction via `SUPERSEDES`) + Hindsight/Graphiti as before.
   - **State transition / causal explanation** (`"switched from X to Y because Z"`, `"PR #N merged"`, `"X failed due to Y"`) -> Emit local bitemporal edge (`valid_from = occurredAt`, closing `valid_to` on superseded edge) + `CAUSED_BY` link in `nuko_kg_edges`.
   - **Transient status** (`isStatusLine === true`) -> Tag with 24h TTL (`expiresAtMs`); do NOT create permanent KG semantic nodes or `nuko_rsi_knowledge` entries.
   - **Repeatable check / procedure** (detected from `nuko_rsi_telemetry` routine runs or recurring dream `ideas`) -> Stage a draft `nuko_rsi_recipe` (or `standingGuard` candidate on >= 2 owner corrections via `rsiCompiler.ts`) instead of appending another prose paragraph to `preferences.md` or `RsiBehaviorPolicy`.
2. **Graphiti Incremental Observe Gate:** In `turnMemory.ts` / `graphiti.ts`, skip `graphiti.observe` for trivial acknowledgement turns (`isTrivialTurnQuery(ownerText)` when the message contains no URLs, paths, entity names, or corrections). Keep `honcho.observe` or batch trivial acks into the next substantive turn so Graphiti stops spending multi-call LLM extraction on `"ok"` / `"thanks"`.

### 2.3 Read-Time Tiered Serving and Semantic-Preserving Fusion

To fix **F1.1** (lexical drop of semantic hits) and **F1.8** (siloed structured knowledge) while reducing wasted tokens:

1. **Tier 0: Local Structured & Procedural Lookup (`< 5 ms`, 0 network, 0 LLM):**
   - Query `nuko_rsi_knowledge` (scoped to `botThreadId` + `allowedProjectIds` + `shared`, filtered by `effectiveConfidence >= 0.45` and `evaluateMemoryScope`).
   - Query `nuko_kg_edges` for exact entity/service/account/machine mentions extracted by `scope.ts` (`extractServiceMentions`, `extractMachineMentions`, `extractAccountTokens`), returning active edges plus 1-to-2 hop `CAUSED_BY`/`SUPERSEDES` neighbors when the query contains causal/temporal cues (`why`, `when`, `changed`, `before`, `since`, `replaced`, `used to`).
   - Match active adopted `nuko_rsi_recipes` by trigger tokens (returning only a 1-line pointer `[Recipe <id>: <name>]` so the Bot calls `t3_bot_recipe(action="run")` instead of re-reading prose steps or issuing 6 manual read tools).
2. **Tier 1: External Semantic Recall (Hindsight + Graphiti + Honcho) with Reciprocal Rank Fusion (RRF):**
   - Preserve full semantic recall from Hindsight and Graphiti for every non-trivial turn (with a short-TTL 120s interactive cache keyed by `(threadId, generation, normalizedQueryHash)` so immediate follow-up retries or identical sub-queries do not re-hit Hindsight's reranker).
   - **Replace the hard lexical cutoff (`memoryOptimizer.ts:247`) with hybrid RRF scoring:**
     $$\text{Score}(c) = w_{\text{rrf}} \cdot \frac{1}{k + \text{engineRank}(c)} + w_{\text{lex}} \cdot \text{lex}(q, c) + w_{\text{rec}} \cdot e^{-\text{age}/\tau} + w_{\text{conf}} \cdot \text{conf}(c) + w_{\text{scope}} \cdot \text{scopeBonus}(q, c)$$
     with $k = 10$. A top-ranked semantic hit from Hindsight or Graphiti (`engineRank <= 2`) with `lex = 0` stays eligible (never hard-dropped by `minRelevanceScore`) unless it is stale, tombstoned, `out_of_scope`, contradicted by a fresher fact, or displaced by higher-scoring candidates within `promptBudgetChars`.
   - **Cross-representation reconciliation:** If a Tier-0 typed fact from `nuko_rsi_knowledge` or `nuko_kg_edges` duplicates a Tier-1 prose line from Hindsight/Graphiti (`detectClaimRelationship === "duplicate"`), serve the shorter typed fact and suppress the verbose prose copy, saving tokens while keeping exact provenance. If they contradict, newer verified timestamp wins and the contradiction is logged for dream revisit.
3. **Tier 2: Deep On-Demand Retrieval:**
   - Full evidence arrays (`t3_bot_knowledge(action="get")` with paging already built in `rsi/tools.ts:107-112`), full historical recall (`t3_bot_recall` with `includeStale: true`), and recipe execution (`t3_bot_recipe(action="run")` with diff-only output).

### 2.4 Procedural Graduation Lifecycle

To stop burning tokens re-explaining learned procedures on every turn:

1. **Observation:** Telemetry detects a recurring read/check routine (`high-routine-spend`) or a behavioral rule in `RsiBehaviorPolicy` that has `helpfulCount >= 5` and `harmfulCount === 0` (`behaviorCurator.ts:24-32`).
2. **Compilation:**
   - Read-and-check procedures graduate into a versioned `nuko_rsi_recipe` (extending `RecipeStepKind` in `recipes.ts:27-31` with bounded read-only kinds: `pr_status_snapshot`, `routine_health_snapshot`, `thread_summary_snapshot`, all strictly read-only and secret-masked).
   - Prohibition/obligation behavioral rules graduate into deterministic `standingGuard` / `preAction` predicates (matching `constitution/rsiCompiler.ts`), removing the prose bullet from `RsiBehaviorPolicy` once the deterministic guard passes its synthesized regression cases (`selfPlay.ts:78-147`).
3. **Fallback & Rollback:** Graduated rules retain their `RsiBehaviorStrategy` history in `retired` state and their `nuko_rsi_recipe_versions` snapshot; any regression triggers instant rollback via `rollbackRecipe` / `rollbackPolicy`.

---

## 3. Surprise- and Novelty-Gated Dreaming & Day Review Triage (Section 10)

### 3.1 Why Count-Based Gating Fails Both Efficiency and Learning

Current dreaming (`dream.ts:974-991`) makes a binary decision using a single scalar (`ownerMessageCount >= 3`). That creates two opposite errors:

- **False positives (token waste):** 3+ routine messages (`"ok"`, `"merge it"`, `"thanks"`) trigger snapshot assembly, optional Instabox self-play, a tool-free dream LLM run, and a possible interactive Bot wake turn, yielding zero applied updates.
- **False negatives (missed learning):** A quiet day with 1 or 2 messages containing a critical owner correction (`"Stop using old@example.com for ExampleAuth, use alice@example.com"`) or a newly contradicted knowledge entry is skipped until a later window, risking stale behavior in the interim.

### 3.2 Deterministic Pre-Dream Surprise & Novelty Scorer (`scoreDreamWindow`)

Insert a pure, deterministic pre-scoring module (`apps/server/src/nuko/memory/dreamSurprise.ts`, <50 ms, 0 LLM tokens, SQLite reads only) inside `dreamLaunchParts` _after_ `readDreamExchanges` and _before_ `readBotCopyFiles`, `runDreamSelfPlay`, and dream LLM launch.

Compute five normalized component signals in $[0, 1]$ over the window `(since, startedAt]`:

1. **Prediction Error / Correction Signal ($S\_{\text{err}}$):**
   - Count of authenticated owner corrections in the window (`nuko_correction_events` + `parseMemoryCorrection` hits on `ownerMessages`). Any count `>= 1` sets $S_{\text{err}} = 1.0$ (hard trigger).
   - Otherwise, combine normalized rates from `nuko_rsi_telemetry` and `dayReviewRecord`: worker/turn failures, stalls, tool error bursts (`>= 2` errors/turn), `verifyEffect` mismatches, and Day Review findings with `severity >= 2`:
     $$S_{\text{err}} = \min\!\Big(1,\; 0.35 \cdot n_{\text{fail}} + 0.30 \cdot n_{\text{dr\_sev2+}} + 0.25 \cdot n_{\text{verify\_mismatch}}\Big)$$
2. **Novelty / Information Gain ($S\_{\text{nov}}$):**
   - Filter `ownerMessages` through `isTrivialTurnQuery()` so `"ok"`/`"thanks"` contribute **0** substantive messages (`n_substantive`).
   - Extract normalized content tokens and domain entities (`extractServiceMentions`, `extractMachineMentions`, paths, URLs, numbers, declarative verbs) from substantive exchanges and compare against the Bot's existing `preferences.md` + active note titles/summaries + prior 14-day dream token set (stored as a compact Bloom/token-hash summary per dream run):
     $$S_{\text{nov}} = \min\!\Big(1,\; \frac{|\text{NewEntities} \cup \text{NewDeclarativeBigrams}|}{\max(8,\; |\text{WindowTokens}| \cdot 0.25)}\Big) \cdot \mathbb{I}(n_{\text{substantive}} \ge 1)$$
   - Add `+0.25` for newly closed `openWork` outcomes with non-empty `reason` or newly resolved PRs from Day Review affecting this Bot's projects.
3. **Contradiction & Spaced Revisit Signal ($S\_{\text{rev}}$):**
   - Check if any substantive owner message or Day Review finding in the window overlaps tokens of an existing `nuko_rsi_knowledge` entry (using `detectClaimRelationship`) and yields `"contradiction"`, or overlaps a `stale` / `contradicted` entry -> sets $S_{\text{rev}} = 1.0$ (hard revisit trigger).
   - Check if a previously cooled-down or rejected dream proposal (`nuko_rsi_dream_reports` / `nuko_rsi_experiment_ledger`) now has **new corroborating evidence** (a fresh owner message citing the same entity/rule after the prior dream timestamp) -> sets $S_{\text{rev}} \ge 0.7$, explicitly allowing spaced re-evaluation when evidence changes.
   - Spaced consolidation heartbeat: if `daysSinceLastCompletedDream >= 7` and `n_substantive >= 2`, set a gentle revisit floor $S_{\text{rev}} = 0.4$ so gradual cross-day patterns still consolidate weekly.
4. **Learning Saturation / Redundancy Penalty ($P\_{\text{sat}}$):**
   - Measure fraction of substantive exchanges whose tokens have Jaccard similarity `>= 0.70` with already-stored `preferences.md` lines, active notes, or recent 72h dream fingerprints.
   - Add saturation damping if the last `k >= 3` completed dreams had `appliedCount === 0` _and_ the current window shows no new entity clusters ($S_{\text{err}} = 0$, $S_{\text{rev}} = 0$):
     $$P_{\text{sat}} = \min(0.6,\; 0.4 \cdot \text{overlapRatio} + 0.1 \cdot \min(3, k_{\text{zero\_applied}}))$$
5. **Composite Surprise Score & Tiered Routing:**
   $$S_{\text{total}} = \max\!\big(S_{\text{err}},\; S_{\text{rev}},\; \text{clamp}_{[0,1]}(0.45 S_{\text{err}} + 0.35 S_{\text{nov}} + 0.20 S_{\text{rev}} - P_{\text{sat}})\big)$$

| Tier                              | Trigger Condition                                                                                                      | Budget & Snapshot Construction                                                                                                                                                                                                                                                                                                                       | Expected Effect                                                                                         |
| :-------------------------------- | :--------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| **Skip (0 tokens)**               | $S_{\text{total}} < 0.25$ and $S_{\text{err}} < 0.5$ and $S_{\text{rev}} < 0.5$                                        | Skip `readBotCopyFiles`, `runDreamSelfPlay`, dream LLM, and Bot wake. Log score breakdown in `nuko_rsi_dream_reports` and `recordAvoidedWork("dream_skip")`.                                                                                                                                                                                         | Eliminates zero-value dreams on trivial-chat days.                                                      |
| **Micro-Dream (10K-14K tokens)**  | $0.25 \le S_{\text{total}} < 0.65$                                                                                     | Include ONLY substantive/high-surprise exchanges (drop trivial acks), only notes/preferences lines matching window entities (not all 20 notes), contradicted knowledge items, and compact cooldown suppression summary (so the LLM does not regenerate cooled-down items). Skip off-host Instabox self-play unless `nuko_correction_events` changed. | Cuts dream input tokens 60%-75% on moderate days while preserving 100% of novel/contradictory evidence. |
| **Full Dream (up to 60K tokens)** | $S_{\text{total}} \ge 0.65$ (e.g., owner correction, contradiction trigger, high error burst, or weekly consolidation) | Full snapshot (`dreamRunText`), full `preferences.md`, active notes, RSI context, Day Review findings, and self-play. Inject a compact "Do not re-propose (active cooldown / recently rejected)" list (max 400 chars) so output tokens are spent on new insights.                                                                                    | Concentrates deep reflection budget on high-learning nights; wakes even on 1-2 message correction days. |

### 3.3 Day Review (#578) Deterministic Pre-Triage

Without breaking `#578`'s contract (day review still runs first, still collects all machines, still runs 100% of `mechanicalFindings`, and still populates `resolved_json` for `#593`):

1. Classify every collected `DayReviewThread` before `planDayReviewChunks` (`dayReview/model.ts:186`):
   - **Priority-Review (always sent to LLM):** `needsReview(thread) === 0` (failed/interrupted/cancelled, unsettled, or has `julioMessages`), OR triggered any mechanical finding, OR has open/closed-unmerged PRs, OR brief/report matches a standing-rule cue lexicon (derived deterministically from `standingRules`, e.g., Mac/local heavy test commands, Codex review mentions, deploy/merge/OAuth keywords, loop/retry phrases).
   - **Clean Settled Routine:** completed, settled, zero mechanical findings, zero `julioMessages`, zero rule-cue matches, all linked PRs merged (or none required).
2. **Stratified Audit Sampling:** Send 100% of Priority-Review threads plus a deterministic 10% hash-sampled slice of Clean Settled Routine threads (keyed on `occurrenceId + threadId`, minimum 2 threads when any exist). Record exact counts (`reviewed` vs `clean-sampled`) in `notChecked` / telemetry so coverage stays transparent.
3. **Fine-Grained Weakness Fingerprinting:** Replace `day_review:${finding.kind}` (`dayReview.ts:570`) with `day_review:${finding.kind}:${normalizedRuleOrRepoSlug}` so distinct broken standing rules do not overwrite each other in `nuko_rsi_weaknesses`.

### 3.4 Evaluation Criteria Proving Equal-or-Better Learning Quality

A dreaming experiment that cuts tokens while learning less MUST fail evaluation. Build a protected Dream Replay Benchmark (20+ multi-day windows in `evals/nuko/rsi/holdout/` derived from anonymized transcripts and synthetic adversarial cases covering 1-2 message corrections, multi-day contradictions, implicit preferences, high-chatter zero-signal days, and subtle standing-rule violations):

1. **Durable Fact Recall (DFR):** Fraction of gold durable owner facts/preferences proposed and passing `dreamFactCheck`. **Gate:** `DFR_candidate >= DFR_baseline` (and `>= 0.95` on correction-bearing windows).
2. **Contradiction Catch Rate (CCR):** Fraction of outdated `preferences.md`/note entries flagged when new owner evidence supersedes an old fact. **Gate:** `CCR_candidate >= CCR_baseline`.
3. **False-Skip Rate (FSR):** Fraction of windows containing >= 1 gold durable fact or contradiction that the pre-gate mistakenly skips. **Gate:** `FSR === 0.0` on explicit correction/contradiction windows; `FSR <= 0.05` overall.
4. **Grounding Precision (GP):** `verified_proposals / total_proposals` through `parseDreamProposals`. **Gate:** `GP_candidate >= GP_baseline`.
5. **Learning Yield per 10K Tokens:** `applied_gold_updates / (total_tokens / 10_000)`. Efficiency wins count **only** after Gates 1 through 4 pass.

---

## 4. Permanent Bounded RSI Efficiency Research Engine (Section 19)

### 4.1 Closed-Loop Architecture Extending `apps/server/src/nuko/rsi/`

Nuko's `apps/server/src/nuko/rsi/` already implements storage (`store.ts`), telemetry (`telemetry.ts`), usage audits (`usageReview.ts`), offline evaluation (`evaluator.ts`), rollback sentinels (`RsiService.ts:2276-2472`), and guardrails (`guardrails.ts`). To turn it into a permanent, bounded efficiency research engine that continuously improves Nuko without looping or drifting, extend `apps/server/src/nuko/rsi/` with six explicit, decoupled stages:

```
[1. Telemetry & Usage Observer]
  nuko_rsi_telemetry + nuko_rsi_avoided_work + nuko_rsi_dream_reports + nuko_day_reviews
        |
        v
[2. Inefficiency Detector (efficiencyScanner.ts)]
  Rolling spend/cache/recall/dream/routine anomaly synthesis (deterministic, 0 LLM)
        |
        v
[3. Rejected-Experiment Ledger Gate (experimentLedger.ts)]
  Blocks rediscovery of rejected/rolled-back hypotheses unless new evidence watermark invalidates prior rejection
        |
        v
[4. ROI Prioritizer]
  Ranks open weaknesses & hypotheses by expected USD/token savings + capability risk / experiment cost
        |
        v
[5. Protected Holdout & Replay Harness]
  Capability-first evaluation (strict non-regression on hard/contradictory/long-horizon recall & learning before crediting cost savings)
        |
        v
[6. Tiered Verification & Review Gate]
  Tier 0 (auto_safe bounded policies) -> Independent verifier + post-adoption telemetry sentinel + auto-rollback
  Tier 1 (guarded recipes/behavior/code PRs) -> Worktree + benchmark proof + Codex review + Owner approval
  Tier 2 (protected_control / TCB) -> Permanently blocked from autonomous execution (human-only)
```

### 4.2 Rejected-Experiment Memory (`nuko_rsi_experiment_ledger`)

Add an additive, append-only SQLite table (`CREATE TABLE IF NOT EXISTS nuko_rsi_experiment_ledger`) in `apps/server/src/nuko/rsi/store.ts` (following Rule 2 in `docs/nuko/SPEC.md`):

- **Columns:**
  - `id TEXT PRIMARY KEY`
  - `bot_thread_id TEXT NOT NULL`
  - `improvement_id TEXT NOT NULL`
  - `domain TEXT NOT NULL`
  - `target_artifact TEXT NOT NULL`
  - `hypothesis_fingerprint TEXT NOT NULL` (canonical hash of `domain + target_artifact + normalized_mechanism_key`, e.g., `policy:memory:promptBudgetChars:down` or canonicalized parameter-delta direction + stemmed hypothesis tokens)
  - `change_payload_hash TEXT NOT NULL` (SHA-256 of canonicalized `changePayloadJson`)
  - `outcome TEXT NOT NULL` (`rejected_holdout` | `rejected_verifier` | `rejected_owner` | `rolled_back_telemetry` | `rolled_back_holdout`)
  - `decision_reason TEXT NOT NULL`
  - `baseline_metrics_json TEXT` / `candidate_metrics_json TEXT`
  - `evidence_watermark_json TEXT NOT NULL` (snapshot of `{ telemetryTurns, totalUsd7d, liveEvalCount, activePolicyVersion, gitRev }` at rejection time)
  - `reopen_condition TEXT NOT NULL` (`new_live_failure` | `spend_regime_2x` | `code_change_in_target` | `owner_reopen`)
  - `created_at TEXT NOT NULL`

- **Enforcement rules:**
  1. Every transition to `rejected` or `rolled_back` in `RsiService` (`verifyImprovement`, `decideImprovement`, `rollbackImprovement`, `reconcile`) appends a row to `nuko_rsi_experiment_ledger` inside the same SQLite transaction.
  2. `proposeImprovement` (`RsiService.ts:1110`) and `persistDreamSettlement` (`dreamIntegration.ts:483`) query `checkLedgerBeforePropose(sql, botThreadId, fingerprint, payloadHash, currentWatermark)`:
     - Exact `change_payload_hash` match -> **permanently blocked** unless `owner_reopen` or `activePolicyVersion` changed.
     - Same `hypothesis_fingerprint` match -> **blocked** unless `currentWatermark` satisfies a concrete reopen condition: (a) `>= 2` new live eval cases captured in the same domain after `created_at`, (b) 7-day spend in the targeted category increased `>= 2.0x` since `created_at`, (c) target code/policy version changed, or (d) owner explicitly reopened the weakness.
  3. Inject the top 5 relevant rejected-ledger entries (one line each: `[Rejected <outcome>]: <title> (<reason>)`) into `readDreamRsiContext` and `t3_bot_rsi(action="status")` so Bots and dreams never waste LLM turns proposing known dead ends.

### 4.3 Spend-Aware ROI Prioritization

Upgrade `computeWeaknessPriority` (`store.ts:709-720`) and `findNextQueuedEvaluatableImprovement` (`store.ts:1069-1100`):

- Wire `readFleetUsageReview` (`usageReview.ts`) outputs into `efficiencyScanner.ts` during a bounded daily scan (or `reflect()`):
  - High-spend routine with high unchanged/repeat output -> `domain: "behavior"`, `fingerprint: "efficiency:recipe-candidate:<taskId>"`, `estimatedWeeklyUsdSavings`.
  - Low prompt-cache hit rate (`< 55%` on `>= 10K` avg input tokens) -> `domain: "behavior"`, `fingerprint: "efficiency:cache-prefix-drift:<botId>"`.
  - High recall noise/truncation or semantic miss -> `domain: "memory"`.
  - High dream spend with low applied yield -> `domain: "dreaming"`.
- Compute expected ROI score alongside capability urgency:
  $$\text{Priority}(w) = \Big(\text{CapabilityScore}(w) + \alpha \cdot \ln\big(1 + \frac{\text{EstWeeklyUsdSaved}(w)}{\max(0.05,\; \text{EstExperimentCostUsd}(w))}\big)\Big) \cdot (0.6)^{\text{failureCount}}$$
  where $\text{CapabilityScore}(w) = \text{severity} \cdot \log_2(2 + \text{frequency}) \cdot \text{DOMAIN\_WEIGHTS}[\text{domain}]$. Severity 4-5 capability/correctness defects keep priority over small cost optimizations, while among equal-severity efficiency items, the highest USD-saved-per-experiment-dollar wins first.

### 4.4 Capability-First Holdout Gate (Closing the Cost-Gaming Loophole)

Modify `checkRsiAdoptionGate` (`guardrails.ts:292-384`) and `evaluator.ts`:

- Require explicit capability sub-metric floors in `candidateMetrics` vs `baselineMetrics`:
  - `memory`: `memory_hard_recall >= baseline`, `memory_contradiction_accuracy >= baseline`, `memory_stale_leak_rate <= baseline`, `memory_paraphrase_recall >= baseline`.
  - `dreaming`: `dreaming_fact_recall >= baseline`, `dreaming_contradiction_catch >= baseline`, `dreaming_false_skip_rate <= baseline`.
  - `behavior`: `behavior_live_owner_correction_pass_rate === 1.0`.
- Only when **all capability sub-metrics are non-regressing** may a `deltaScore === 0` proposal with verified `hasCostImprovement` pass autonomous adoption. Any regression in a capability sub-metric forces `holdoutPassed = false`, regardless of token/USD savings.

### 4.5 Immutable Section 19 Safety Guardrails

The permanent RSI efficiency engine is strictly bounded by non-modifiable controls enforced in code (`guardrails.ts`, `RsiService.ts`, `pullRequests/mergeGate.ts`):

1. **No self-modification of permissions or risk tiering:** `PROTECTED_RSI_PATH_PATTERNS` (`guardrails.ts:22-36`) already classifies `constitution/`, `rsi/guardrails.ts`, `rsi/RsiService.ts`, `rsi/store.ts`, `rsi/tools.ts`, `rsi/rpc.ts`, `contracts/src/nuko/rsi.ts`, `pullRequests/mergeGate.ts`, `approval*.ts`, `credentialFloor.ts`, `botRules.ts`, and `sessionRules.ts` as `protected_control`. Add `rsi/experimentLedger.ts` and `memory/dreamFactCheck.ts` to `PROTECTED_RSI_PATH_PATTERNS` so RSI can never weaken its own anti-rediscovery ledger or dream provenance verifier.
2. **No self-modification of acceptance criteria or holdout benchmarks:** `holdoutCases.ts`, `evaluator.ts`, `liveReplay.ts`, `evals/nuko/rsi/holdout*`, and `evals/mcp-tool-use/cases/*` remain `protected_control`. Add a startup integrity check verifying holdout case counts and SHA-256 digests cannot shrink across autonomous runs.
3. **No self-modification of resource ceilings or kill switches:** `nuko_rsi_budgets` (`dailyTokenBudget`, `dailyUsdBudget`, `maxConcurrentExperiments`, `maxDailyAdoptions`, `maxRecursionDepth`, `maxBotPingPongPerHour`, `autonomousEnabled`, `autoApplyMemoryKnowledge`) is mutated **only** by authenticated owner RPC (`nuko.rsi.updateBudget`). Bot MCP tools (`t3_bot_rsi`) have no action to alter budgets, and `PROTECTED_ARTIFACT_PREFIXES` (`guardrails.ts:65-70`) blocks `budget:`, `permissions:`, `acceptance:`, and `deployment:`.
4. **No autonomous production deployment or self-merge:** Code-level efficiency proposals (`domain: "software"`) always classify as `guarded` or `protected_control` (`requiresOwnerApproval: true`), run in isolated worktrees/dev state (never `~/.nuko/userdata` or `~/.t3/userdata`), require failing-or-baseline benchmark proof before fix + green checks after fix + independent cross-model Codex review (`assertIndependentVerifier`, `RSI_VERIFY_APPROVE:<id>`), and require explicit human merge/deploy.
5. **Append-only experiment ledger and evaluation audit trail:** Neither Bots nor autonomous RSI daemons expose any delete/truncate API for `nuko_rsi_experiment_ledger`, `nuko_rsi_evaluations`, or `nuko_rsi_policy_versions`.

---

## 5. Ranked Falsifiable Hypotheses (Top 5)

All 5 hypotheses respect Rule 1 (`docs/nuko/SPEC.md`): zero edits to shared upstream files; all code lives inside Nuko-owned `apps/server/src/nuko/` and `packages/contracts/src/nuko/`.

### R4-H1 (Rank 1): Hybrid Semantic-Preserving Recall Fusion, Tier-0 Structured Lookup, and Trivial Observe Gate

- **Claim:** Replacing the lexical hard-cutoff in `rankAndReconcileMemories` with Reciprocal Rank Fusion (engine semantic rank + lexical relevance + scope + freshness), adding a `<5 ms` Tier-0 lookup over `nuko_rsi_knowledge`, and gating trivial acknowledgements out of `graphiti.observe` will simultaneously fix zero-overlap paraphrase drops, reduce Graphiti write LLM calls, and lower interactive turn recall overhead without shrinking retrieved capability.
- **Scope:** Medium
- **Exact files to modify:**
  - `apps/server/src/nuko/rsi/memoryOptimizer.ts` (replace hard `lexicalRelevance < minRelevanceScore` drop with RRF fusion; add typed-fact dedup preference)
  - `apps/server/src/nuko/memory/turnMemory.ts` (add Tier-0 `nuko_rsi_knowledge` read, short-TTL interactive query cache, trivial-query gate on `observe`, lazy `emitFullFallback`)
  - `apps/server/src/nuko/memory/graphiti.ts` (skip trivial ack episodes when no entities/corrections present)
  - `apps/server/src/nuko/rsi/holdoutCases.ts` (add 16 hard/paraphrase/contradictory/long-horizon memory benchmark cases)
  - `apps/server/src/nuko/rsi/liveReplay.ts` & `apps/server/src/nuko/rsi/RsiService.ts` (remove circular lexical-only oracle assumption; record engine rank in `LiveMemoryReplayCandidate`)
- **Baseline vs Target Metrics:**
  - _Semantic paraphrase recall (0-token-overlap gold hits):_ Baseline `0%` (hard-filtered by `memoryOptimizer.ts:247`) -> Target `>= 90%`.
  - _Graphiti background `observe` episode volume:_ Baseline `100%` of the owner turns -> Target `<= 70%` (`>= 30%` reduction in multi-LLM Graphiti ingests on trivial turns).
  - _Interactive turn recall latency (p50) / redundant ranking calls:_ Baseline 2x `rankAndReconcileMemories` calls per turn (main + `emitFullFallback`) and 0% interactive cache hit -> Target 1x ranking per turn and `>= 20%` fewer redundant engine HTTP recalls within 120s repeat topics.
  - _Injected prompt chars:_ Target `<= 1,600` chars (equal or tighter than baseline) with strictly higher recall.
- **Capability Preservation Tests:**
  - Hard paraphrase suite (synonym/abstraction queries with 0 shared words with target memory).
  - Cross-engine contradiction suite (Graphiti ended vs Hindsight active; newer owner correction overriding older shared rule across scopes).
  - Ambiguous scope isolation suite (`service=ExampleAuth account=alice@example.com` vs `service=Gmail account=bob@example.com` on overlapping queries).
  - Long-horizon retention suite (60-to-180 day durable architectural facts vs 36-hour transient status lines; verify durable facts are never evicted by recency decay).

### R4-H2 (Rank 2): Surprise- and Novelty-Gated Tiered Dreaming and Day Review Signal Triage

- **Claim:** Replacing `ownerMessageCount >= 3` with deterministic multi-signal surprise/novelty scoring (Skip / Micro-Dream / Full Dream) and triaging clean settled threads out of Day Review LLM chunks (keeping a 10% deterministic audit sample) will cut nightly reflection LLM tokens by 40% to 60% while improving Durable Fact Recall on low-volume correction days and preserving `#578`, `#579`/`#585`, and `#593`.
- **Scope:** Medium
- **Exact files to modify:**
  - `apps/server/src/nuko/memory/dreamSurprise.ts` (new: deterministic `scoreDreamWindow` with $S_{\text{err}}$, $S_{\text{nov}}$, $S_{\text{rev}}$, $P_{\text{sat}}$)
  - `apps/server/src/nuko/memory/dream.ts` (wire `scoreDreamWindow` into `dreamLaunchParts`; add Micro-Dream compact snapshot builder; inject compact cooldown list into prompt)
  - `apps/server/src/nuko/rsi/dreamIntegration.ts` (persist surprise score breakdown; replace blunt `minOwnerMessages = 5` recommendation with surprise threshold tuning)
  - `apps/server/src/nuko/dayReview/model.ts` (add deterministic `triageDayReviewThreads` + 10% hash-sampled clean audit slice before chunk packing)
  - `apps/server/src/nuko/dayReview/dayReview.ts` (fine-grained weakness fingerprint `day_review:<kind>:<ruleOrRepo>`; report clean-sampled counts)
  - `packages/contracts/src/nuko/rsi.ts` (additive optional fields on `RsiDreamPolicy` and `RsiDreamReport`)
- **Baseline vs Target Metrics:**
  - _Combined nightly Day Review + Dream input/output tokens:_ Baseline 100% of threads packed up to 12 chunks (720K chars) + full 60K dream budget on any 3-message day -> Target `40% to 60%` reduction in nightly LLM tokens over a 14-day replay log.
  - _Durable Fact Recall (DFR) on 1-to-2 message correction windows:_ Baseline `0%` (skipped by `minOwnerMessages = 3`) -> Target `>= 95%`.
  - _Overall DFR and Contradiction Catch Rate (CCR):_ Target `>= baseline` (zero regression).
  - _False-Skip Rate (FSR) on correction/contradiction windows:_ Target `0%`.
- **Capability Preservation Tests:**
  - 20-window longitudinal dream replay harness (including 1-message correction nights, 5-message trivial-chatter nights, multi-day contradicting note updates, and OpenCode tool-free formatting checks per `#579`/`#585`).
  - Day Review adversarial injection test: plant subtle standing-rule violations inside otherwise "clean" settled threads to verify rule-cue lexicon + 10% audit sample catches them and `resolved_json` for `#593` stays 100% identical.

### R4-H3 (Rank 3): Rejected-Experiment Ledger, ROI Prioritization, and Capability-First Adoption Gate

- **Claim:** Adding an append-only `nuko_rsi_experiment_ledger`, wiring `readFleetUsageReview` spend drains into ROI-ranked weakness prioritization, and closing the `deltaScore === 0` cost-gaming gate loophole will eliminate repeated rediscovery of rejected hypotheses, focus RSI cycles on top spend drivers, and prevent any capability-regressing cost optimization from auto-adopting.
- **Scope:** Small-to-Medium
- **Exact files to modify:**
  - `apps/server/src/nuko/rsi/experimentLedger.ts` (new: canonical fingerprinting, watermark comparison, reopen-condition checks)
  - `apps/server/src/nuko/rsi/store.ts` (additive `nuko_rsi_experiment_ledger` table + spend-aware `computeWeaknessPriority` + ROI-ordered `findNextQueuedEvaluatableImprovement`)
  - `apps/server/src/nuko/rsi/RsiService.ts` (ledger write on reject/rollback; ledger check in `proposeImprovement`; wire `efficiencyScanner` into `reflect()`)
  - `apps/server/src/nuko/rsi/guardrails.ts` (add `experimentLedger.ts` and `dreamFactCheck.ts` to `PROTECTED_RSI_PATH_PATTERNS`; require non-regressing capability sub-metrics before `deltaScore === 0` cost adoption)
  - `apps/server/src/nuko/rsi/dreamIntegration.ts` (consult ledger before inserting `dhyp_` improvements; show top rejected ledger items in dream context)
  - `apps/server/src/nuko/rsi/usageReview.ts` (export structured spend-drain findings for `efficiencyScanner`)
- **Baseline vs Target Metrics:**
  - _Rejected/rolled-back hypothesis rediscovery rate (without new evidence):_ Baseline `100%` rediscoverable on next `reflect()` or paraphrased dream -> Target `0%`.
  - _Capability-regressing cost-cut auto-adoption rate:_ Baseline vulnerable when `deltaScore === 0` on 2-case holdout -> Target `0%` (blocked by per-sub-metric capability floor).
  - _Time-to-surface top fleet spend anomaly into RSI queue:_ Baseline manual only (never automated) -> Target `<= 24h` automatic ROI-ranked surfacing.
- **Capability Preservation Tests:**
  - Synthetic adversarial proposal tests: (a) policy cutting `promptBudgetChars` from `1600` to `400` that preserves simple holdout score while dropping a hard paraphrase/long-horizon case must be rejected; (b) re-proposing a rejected patch with paraphrased title must be blocked until a valid reopen watermark triggers; (c) autonomous attempt to touch `experimentLedger.ts`, `holdoutCases.ts`, or `nuko_rsi_budgets` must fail closed as `protected_control`.

### R4-H4 (Rank 4): Executable Procedural Graduation (Prose Rules to Trigger-Indexed Recipes and Deterministic Guards)

- **Claim:** Compiling high-frequency read/check routines into trigger-indexed `nuko_rsi_recipes` (served as 1-line trigger pointers rather than prose instructions) and graduating high-utility `RsiBehaviorPolicy` prohibitions into deterministic `standingGuard` checks will reduce per-turn procedural prompt overhead by `>= 40%` while maintaining equal-or-better procedural execution fidelity.
- **Scope:** Medium
- **Exact files to modify:**
  - `apps/server/src/nuko/rsi/recipes.ts` (add read-only `pr_status_snapshot` and `routine_health_snapshot` step kinds; add `triggerKeywords` metadata and `matchRecipesForQuery`)
  - `apps/server/src/nuko/rsi/behaviorCurator.ts` (add `graduated_to_guard` retirement state and trigger-compact rendering)
  - `apps/server/src/nuko/memory/turnMemory.ts` (inject matching recipe trigger pointers in Tier-0 compact form instead of full prose procedures)
  - `apps/server/src/nuko/sessionRules.ts` (exclude graduated rules already enforced deterministically by `standingGuard` when active)
- **Baseline vs Target Metrics:**
  - _Procedural prompt chars injected per turn (`RsiBehaviorPolicy` + recalled procedural prose):_ Baseline up to `1_800` chars rules + recalled how-to lines -> Target `>= 40%` reduction in procedural prompt tokens.
  - _Routine LLM tool-call round-trips on converted read-and-diff checks:_ Baseline 4-8 tool calls per check -> Target 1 deterministic `t3_bot_recipe(action="run")` call (returning `unchanged: true` at ~0 reasoning tokens when hash matches).
- **Capability Preservation Tests:**
  - Multi-step procedural compliance eval (`evals/mcp-tool-use/cases/nuko.ndjson`): verify Bots execute the exact required steps via recipe/guard with `>= 98%` fidelity, zero increase in owner corrections, and full semantic access via `t3_bot_recipe` / `t3_bot_knowledge(action="get")` when asked "how does X work?".

### R4-H5 (Rank 5): Incremental Local Temporal/Causal KG Overlay and Cross-Engine Graphiti Cleanup Parity

- **Claim:** Adding a lightweight local SQLite bitemporal/causal edge table (`nuko_kg_nodes`, `nuko_kg_edges`) with 1-to-2 hop Personalized PageRank traversal for causal/historical queries and extending Nightly Cleanup (`#593`) with reversible Graphiti `v1/facts/end` curation will eliminate Hindsight/Graphiti stale drift and substantially improve multi-hop causal/temporal recall accuracy at `<30 ms` local latency and zero per-turn LLM cost.
- **Scope:** Large
- **Exact files to modify:**
  - `apps/server/src/nuko/rsi/knowledgeGraph.ts` (new: SQLite bitemporal/causal edge store + 2-hop PPR retrieval)
  - `apps/server/src/nuko/rsi/knowledge.ts` & `apps/server/src/nuko/rsi/store.ts` (emit typed edges on `recordKnowledge` / contradiction / supersession)
  - `apps/server/src/nuko/memory/graphiti.ts` (implement optional `list`, `read`, `curate` engine methods or bounded cleanup adapter with `v1/facts/end` + restore contract)
  - `apps/server/src/nuko/memory/nightlyCleanup/stage.ts` & `detect.ts` (remove Hindsight-only hard stop behind a flag/capability check; log Graphiti removals under the same write-ahead Undo table)
- **Baseline vs Target Metrics:**
  - _Cross-engine stale divergence (facts invalidated in Hindsight still active in Graphiti):_ Baseline `100%` uncleaned (`GRAPHITI_NOT_CLEANED`) -> Target `>= 90%` parity after nightly cleanup.
  - _Multi-hop causal/temporal holdout accuracy ("why did X change and what depended on it?"):_ Baseline single-hop flat text recall -> Target `>= +25%` exact-chain recall accuracy at `< 30 ms` local traversal latency.
- **Capability Preservation Tests:**
  - Multi-hop contradiction and temporal-ordering suite (A -> B -> C migrations over 90 days; verify point-in-time queries `"what did we use before Nov?"` still return historical truth while `"what do we use now?"` returns only C).
  - Reversible Graphiti cleanup Undo test (verify `nuko.rsi.undoMemoryCleanup` restores Graphiti facts cleanly and never re-removes owner-restored lines).

---

## 6. Literature Classification (Section 16)

### Category Definitions (1 through 5)

| Category       | Label                                           | Action Rule for Nuko                                                                                                                                  |
| :------------- | :---------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Category 1** | **Direct High-ROI Adoption**                    | Core mechanism directly solves an audited Nuko bottleneck with minimal architectural risk. Build in Phase 2/3.                                        |
| **Category 2** | **Selective Mechanism Adaptation**              | Borrow specific algorithmic primitives (scoring, paging, traversal, gating) while rejecting the paper's full runtime or LLM-heavy orchestration loop. |
| **Category 3** | **Already Instantiated / Extend Existing Seam** | Paradigm is already running in Nuko's codebase; do not rebuild. Close audited deltas only.                                                            |
| **Category 4** | **Exploratory / Prototype Behind Eval Gate**    | Worth offline prototyping only after expanded holdout benchmarks and telemetry infrastructure mature.                                                 |
| **Category 5** | **Reject / Anti-Pattern for Nuko**              | Increases inference cost, breaks provenance/constitution trust boundaries, or degrades capability on hard/long-horizon tasks. Do not adopt.           |

### Classification Matrix

| Paper / System                                                          | Primary Citation                                                                                                                                                                                   | Category                                                                                                                           | What Nuko Should Adopt / Keep                                                                                                                                                                                                                                                             | What Nuko Must Reject / Avoid                                                                                                                                                                                                                                              | Exact Nuko Mapping                                                                           |
| :---------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| **Surprise-Driven / Active Memory Consolidation (EM-LLM, Titans, CLS)** | Fountas et al., _Human-inspired Episodic Memory for Infinite Context LLMs_ (EM-LLM), arXiv:2407.09450 (2024); Behrouz et al., _Titans: Learning to Memorize at Test Time_, arXiv:2501.00663 (2025) | **Category 1** (for prediction-error / surprise gating); **Category 5** (for Titans test-time neural weight updates on API models) | Prediction-error and Bayesian-surprise event boundary gating: trigger consolidation (dreaming / KG update) in proportion to correction signal, novelty, and contradiction rather than fixed message counts (EM-LLM event segmentation + Titans surprise magnitude).                       | Do not pursue test-time gradient weight updates (infeasible on hosted Claude/OpenAI/Gemini APIs) or perplexity-pass LLM scoring on every turn; approximate surprise deterministically from telemetry, corrections, and token/entity novelty.                               | `dreamSurprise.ts`, `dream.ts` (R4-H2)                                                       |
| **Voyager Skill Library**                                               | Wang et al., _Voyager: An Open-Ended Embodied Agent with Large Language Models_, arXiv:2305.16291 (2023)                                                                                           | **Category 1**                                                                                                                     | Compositional, versioned, executable skill library retrieved by trigger/description so learned multi-step procedures execute deterministically instead of being re-derived from prose prompts on every turn.                                                                              | Reject arbitrary unverified code generation/execution in production; keep Nuko's declarative schema validation (`validateRecipeSpec`), secret redaction, read-only step allowlist, and test-before-adopt gate.                                                             | `rsi/recipes.ts`, `turnMemory.ts` Tier-0 trigger index (R4-H4)                               |
| **Zep / Graphiti Temporal Knowledge Graph**                             | Rasmussen et al., _Zep: A Temporal Knowledge Graph Architecture for Agent Memory_, arXiv:2501.13956 (2025)                                                                                         | **Category 3**                                                                                                                     | Already deployed in `memory/graphiti.ts` with bitemporal `valid_at` / `invalid_at` / `created_at` / `expired_at` tracking. Extend by adding local incremental bitemporal/causal edge indexing, gating trivial `observe` calls, and adding Graphiti parity to Nightly Cleanup (`#593`).    | Reject sending every trivial chat turn through Graphiti's multi-LLM episode ingestion pipeline (`graphiti.ts:98`).                                                                                                                                                         | `memory/graphiti.ts`, `nightlyCleanup/stage.ts`, `rsi/knowledgeGraph.ts` (R4-H1, R4-H5)      |
| **Reflexion**                                                           | Shinn et al., _Reflexion: Language Agents with Verbal Reinforcement Learning_, NeurIPS 2023, arXiv:2303.11366                                                                                      | **Category 3**                                                                                                                     | Already instantiated via nightly dreaming (`dream.ts`), live replay capture (`liveReplay.ts`), and `behaviorCurator.ts`. Extend with an explicit **rejected-experiment episodic ledger** (`nuko_rsi_experiment_ledger`) so verbal reflection never loops on already-falsified hypotheses. | Reject unbounded per-turn verbal self-reflection loops that burn extra model calls on every failure without quantitative holdout checks.                                                                                                                                   | `rsi/experimentLedger.ts`, `rsi/RsiService.ts`, `rsi/dreamIntegration.ts` (R4-H3)            |
| **ACE (Agentic Context Engineering)**                                   | Referenced directly in `apps/server/src/nuko/rsi/behaviorCurator.ts:242`                                                                                                                           | **Category 3**                                                                                                                     | Keep incremental `add`/`edit`/`retire` delta curation and `helpfulCount`/`harmfulCount` utility scoring (`behaviorCurator.ts`). Extend with automatic graduation of high-utility rules into deterministic guards/recipes.                                                                 | Reject letting behavior playbooks grow unbounded in system prompts or bypassing `evaluateBehaviorPolicyQuality` and live owner-correction checks.                                                                                                                          | `rsi/behaviorCurator.ts`, `constitution/rsiCompiler.ts` (R4-H4)                              |
| **HippoRAG**                                                            | Gutiérrez et al., _HippoRAG: Neurobiologically Inspired Long-Term Memory for Large Language Models_, NeurIPS 2024, arXiv:2405.14831                                                                | **Category 2**                                                                                                                     | Borrow hippocampal-style **entity-indexed graph lookup + Personalized PageRank (1-to-2 hop traversal)** to answer multi-hop causal/temporal queries over local typed facts (`nuko_kg_edges`) without extra LLM calls at query time.                                                       | Reject running full LLM OpenIE triple extraction on every chat turn; extract triples deterministically from structured writes/corrections and asynchronously during Micro/Full Dreams only.                                                                                | `rsi/knowledgeGraph.ts`, `turnMemory.ts` Tier-0 lookup (R4-H5)                               |
| **MemGPT / Letta**                                                      | Packer et al., _MemGPT: Towards LLMs as Operating Systems_, arXiv:2310.08560 (2023)                                                                                                                | **Category 2**                                                                                                                     | Borrow tiered memory hierarchy (working context vs compact core pointers vs on-demand archival paging via `t3_bot_recall` / `t3_bot_knowledge(action="get")`) and explicit context-pressure budgeting.                                                                                    | Reject letting the LLM freely self-edit its core system/persona prompt (`core_memory_replace`). In Nuko, `preferences.md` and shared rules are owner-attested (`constitution/lineage.ts`) and dream wakes are strictly read-only/shrink-guarded.                           | `turnMemory.ts`, `sessionRules.ts`, `rsi/tools.ts` (R4-H1, R4-H4)                            |
| **Self-RAG**                                                            | Asai et al., _Self-RAG: Learning to Retrieve, Generate, and Critique through Self-Reflection_, ICLR 2024, arXiv:2310.11511                                                                         | **Category 2** (retrieval-necessity gating and grounding verification); **Category 4** (learned lightweight router classifier)     | Borrow two concepts: (1) adaptive retrieval necessity (skipping/narrowing retrieval when local working/Tier-0 context already suffices, without dropping hard recall), and (2) strict claim-to-evidence grounding (already enforced deterministically in `dreamFactCheck.ts`).            | Reject fine-tuning custom reflection tokens or adding an extra LLM critique/relevance-grading call on the interactive turn hot path (too slow and expensive). Use deterministic + embedding RRF first; prototype a tiny local router only in Phase 3 behind holdout evals. | `turnMemory.ts`, `rsi/memoryOptimizer.ts`, `memory/dreamFactCheck.ts` (R4-H1)                |
| **Generative Agents**                                                   | Park et al., _Generative Agents: Interactive Simulacra of Human Behavior_, UIST 2023, arXiv:2304.03442                                                                                             | **Category 5**                                                                                                                     | Only its observation that reflection should be gated by accumulated salience rather than raw wall-clock ticks (which is strictly dominated by surprise/prediction-error gating in Section 3).                                                                                             | Reject flat natural-language memory streams scored by `recency + importance + relevance` with recursive LLM reflection trees. That design causes the exact prose bloat, repeated consolidation, high token spend, and contradiction drift observed in Nuko's audit.        | Superseded by multi-modal representation (Section 2) and surprise-gated dreaming (Section 3) |

---

## 7. Recommended Phase 2/3 Execution Sequence

1. **First (Protect Capability & Stop Loop Waste): R4-H3 + R4-H1's holdout/RRF core.** Close the `deltaScore === 0` cost-gaming loophole, expand `holdoutCases.ts` with hard/paraphrase/contradictory/long-horizon cases, deploy `nuko_rsi_experiment_ledger`, and fix `memoryOptimizer.ts`'s lexical hard-drop. This guarantees every subsequent efficiency experiment is measured against a trustworthy, non-gameable benchmark.
2. **Second (Largest Immediate Nightly Token Win): R4-H2.** Deploy `dreamSurprise.ts` (Skip / Micro-Dream / Full Dream) and Day Review deterministic triage + 10% stratified audit sampling, validated on a 14-day replay log proving DFR/CCR non-regression.
3. **Third (Ongoing Per-Turn Token Reduction): R4-H4.** Graduate verified recurring routines and high-utility behavioral rules into trigger-indexed `nuko_rsi_recipes` and `standingGuard` checks.
4. **Fourth (Long-Horizon Multi-Hop & Cross-Engine Consistency): R4-H5.** Add the local bitemporal/causal KG overlay (`nuko_kg_nodes`/`nuko_kg_edges`) with 2-hop PPR traversal and bring Graphiti into Nightly Cleanup parity with full Undo support.
