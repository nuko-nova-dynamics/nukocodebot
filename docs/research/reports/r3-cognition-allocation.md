# R3: Agent Cognition, Metacognitive Allocation, and Safe Speculative Execution

**Author:** Researcher 3 (Agent Cognition and Inference Allocation)
**Date:** 2026-12-10
**Scope:** Brief Sections 4, 11, 12, 14, and 16
**Non-negotiable constraints:** Never throttle reasoning on genuinely hard or novel tasks; never swap to weaker models without controlled holdout proof of equal or better capability; never duplicate external side effects, bypass approval rules, or execute unapproved mutations speculatively.

## Executive Summary

Nuko already has strong foundations for safe bounded cognition (`inferenceRouter.ts`, `rsi/recipes.ts`, `approvalClassifier.ts`, `constitution/preAction.ts`, `alreadyHandled/`), but forensic inspection of the codebase and live telemetry on `the local build host` reveals four structural leaks where intelligence is either misallocated or blind:

1. **Adaptive routing is mostly unwired.** `resolveAdaptiveInferencePolicy` (`apps/server/src/nuko/inferenceRouter.ts:124`) defines six task kinds, yet production code invokes it only for `heartbeat` and `dream`. Non-heartbeat routines and simple wakes bypass it. In local Claude Code transcripts (`221` sessions, `35,530` API turns), `95.2%` of turns run at `high` effort (`1` turn at `low`); in local Codex sessions (`97` sessions), `87.6%` run at `xhigh` or `high`. Reasoning tokens consume `28.7%` to `46.6%` of output tokens across frontier models.
2. **Stall and ping-pong detectors miss active livelocks and misclassify unidirectional traffic.** `workerStallWatch.ts` detects only wall-clock silence (`15` minutes), so active retry loops reset `lastActivityAtMs` on every failed call. In `statev2.sqlite` (`1,467` tool-bearing turns), `7.2%` of turns (`106`) repeat exact failing tool signatures (`222` duplicate failures), `164` consecutive failure streaks reach length `>= 2`, and `20` cancelled turns average `646.1s` (`2.25x` the `286.7s` completed-turn average) before manual intervention. Meanwhile, all `27` rows in `nuko_rsi_ping_pong_events` across `11` bot pairs are strictly unidirectional, meaning legitimate fan-out/reporting consumes up to `9/12` of the hourly pair budget without any back-and-forth loop.
3. **Linked worker telemetry is silently dropped.** On `the local build host`, `orchestration_v2_projection_provider_turns` holds `1,440` turns (`6.65B` input tokens, `17.32M` output tokens), yet `nuko_rsi_telemetry`, `nuko_rsi_recipes`, and `nuko_rsi_avoided_work` all have `0` rows. `resolveOwningBotThreadId` (`apps/server/src/nuko/rsi/telemetry.ts:806-824`) checks only local bot ownership and ignores `thread.linkOrigin.nukoBotThreadId`, dropping `79.5%` (`481/605`) of threads on linked worker hosts.
4. **Over two-thirds of turns open with deterministic read-only fetches.** In `statev2.sqlite`, `67.2%` (`988/1,471`) of tool-bearing turns start with a strictly read-only command or read call (`43.0%` run read-only `git` in the first three calls; `58.8%` of all `38,595` tool calls are read-only), and Claude transcripts show `6.76%` exact unnecessary file re-reads (`197/2,915` `Read` calls). Safe, read-only parallel context preparation at turn launch can remove serial round-trips with zero side-effect risk.

---

## 1. Forensic Audit of Inference Allocation and Wasted Cognition

### 1.1 Current Nuko Control Surfaces

| Module                            | Exact Path & Symbols                                                                                                                                                                          | What It Allocates or Guards                                                                                                                                                                                                                                                                                                                    | Measured Gap / Blind Spot                                                                                                                                                                                                                                                                      |
| :-------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adaptive effort router            | `apps/server/src/nuko/inferenceRouter.ts` (`resolveAdaptiveInferencePolicy:124`, `TARGET_TIER_BY_TASK:111`, `escalationReasonFor:101`)                                                        | Maps `heartbeat`/`simple_wake` to `low`, `routine`/`dream` to `medium`, and `interactive`/`complex_worker` to `default`. Restores `default` on `highRiskOrSensitive`, `unknownRisk`, `priorFailure`, `consecutiveFailures >= 1`, `retryAttempt >= 1`, or `lowConfidence`. Never guesses unadvertised provider options.                         | Called only at `routines/heartbeat.ts:777`, `routines/routineTasks.ts:556` (`dream`), and `routines/dreamFallback.ts:46` (`dream`). Never wired for general `routine` (`routineTasks.ts:464-532`) or `simple_wake` (`BotWakeReactor.ts`). Has no mid-turn or retry-streak escalation feedback. |
| Provider failover                 | `apps/server/src/nuko/backupModel.ts` (`makeNukoBackupModel:133`, `nukoRoutineModelFallback:79`, `retryOnBackup:155`, `returnToMain:241`)                                                     | Retries once on a Bot's `backupModel` after provider outage/sign-out/model removal (excluding `usage_limit` at line `179`), holds unconfirmed outages for `UNCONFIRMED_HOLD_MS = 10 min` (`119`), and returns to main once healthy.                                                                                                            | Strictly availability failover, not cognitive allocation. Never downgrades on cognitive difficulty; preserves owner's model choice cleanly.                                                                                                                                                    |
| Worker stall detector             | `apps/server/src/nuko/workerStallWatch.ts` (`nukoActiveRunActivity:266`, `makeWorkerStallTracker:447`, `makeLocalWorkerStallWatcher:572`)                                                     | Queries SQLite projection tables without loading full payloads (`readActiveRunActivitySql:129`) and wakes the watching Bot once when an active run stays silent for `WORKER_STALL_THRESHOLD_MS = 15 min` (`openWork/thresholds.ts:25`), pausing during pending user input or declared background tasks.                                        | Pure silence detector. An agent trapped in a fast retry loop continuously updates `orchestration_v2_projection_turn_items.updated_at`, resetting `quietSinceMs` indefinitely. Zero detection of livelock or zero-progress tool loops.                                                          |
| In-flight call attestation        | `apps/server/src/nuko/botCallsInFlight.ts` (`nukoTurnHanded:120`, `nukoCallRun:260`, `nukoDrainBotCalls:322`)                                                                                 | Binds MCP calls to exact active runs via provider turn stamps (`x-codex-turn-metadata`) or live-mark ordering, draining prior calls up to `NUKO_DRAIN_CAP_MS = 2,000 ms` (`10`) before the next run starts.                                                                                                                                    | Prevents cross-turn authority bleed and duplicate turn attribution. Any speculative prefetch must remain strictly read-only and outside attested mutation lanes so `nukoCallRun` invariants hold.                                                                                              |
| Bot chain & approval lock         | `apps/server/src/nuko/botChain.ts` (`nukoCheckBotChain:162`, `nukoWithChainLock:704`, `botApprovalRefusal:648`)                                                                               | Serializes reporting-chain updates and Bot approval answers behind a single mutex (`Semaphore.makeUnsafe(1)` at `711`) with FNV-1a rule-set stamps (`nukoApprovalRulesStamp:610`).                                                                                                                                                             | Enforces atomic authority checks. No speculative approval or pre-commit mutation is permitted past this lock.                                                                                                                                                                                  |
| Deterministic approval classifier | `apps/server/src/nuko/approvalClassifier.ts` (`classifyBotApproval:331`, `runsInlineCode:151`, `sendsData:291`, `protectedPath:82`)                                                           | Fail-closed POSIX shell/path classifier splitting approvals into `bot`, `julio`, or `person`. Rejects parent traversal (`..`), Windows paths, protected/secret/credential paths, opaque inline interpreters, and outbound network sends (`curl`/`wget`/`rsync`/`git push`).                                                                    | Authoritative boundary for zero-side-effect speculation: any speculative read command must pass an even stricter read-only subset of `approvalClassifier.ts` and `credentialFloor.ts`.                                                                                                         |
| Pre-action constitution gate      | `apps/server/src/nuko/constitution/preAction.ts` (`evaluateThreadLaunchPreAction:730`, `evaluateBotAskPreAction:945`, `evaluateSendToUserPreAction:1003`, `evaluateBotMessagePreAction:1116`) | Deterministically blocks retired context-cap boilerplate (`context_cap_policy`, `fresh_worker_context_rot`), unrequested approvals (`unrequested_approval`), wrong CI runners (`ci_runner_visibility`), unverified live status claims (`unverified_live_status`), redundant merge cards (`redundant_merge_ask`), and compiled RSI hard guards. | Strong post-decision blocker, but rejects only after the LLM already spent tokens generating the blocked call. Does not yet detect repeated tool failure loops or supply pre-flight hints for high-failure MCP tools (`pull_request_create`, `preview_wait_for`, `t3_bot_message`).            |
| RSI telemetry & weakness engine   | `apps/server/src/nuko/rsi/telemetry.ts` (`recordTurnTelemetryAndDetectWeaknesses:436`, `handleOrchestrationDomainEventForRsi:981`, `resolveOwningBotThreadId:806`)                            | Prices terminal turns via cached LiteLLM rates (`usage-model-rates.json`) or fallbacks, tracks cache hit rate (`< 55%` weakness), tool error bursts (`>= 2` in one turn or `>= 35%` over `20` turns), frequent compactions (`>= 3`), and routine spend (`>= 60%` and `>= $1.50`).                                                              | Runs only post-turn (`TERMINAL_PROVIDER_TURN_STATUSES:752`), never mid-turn. Drops all linked worker threads because `resolveOwningBotThreadId` ignores `linkOrigin.nukoBotThreadId`.                                                                                                          |
| RSI guardrails & ping-pong        | `apps/server/src/nuko/rsi/guardrails.ts` (`classifyRsiRiskTier:74`, `checkRsiAdoptionGate:292`, `recordAndCheckBotPingPong:386`)                                                              | Protects safety paths (`PROTECTED_RSI_PATH_PATTERNS:22`), enforces independent verifier + holdout + non-negative `deltaScore` (or cost reduction) for adoption, and caps Bot-to-Bot pair messages at `maxBotPingPongPerHour = 12` (`holdoutCases.ts:205`), invoked from `botMessage.ts:425`.                                                   | Collapses directed messages into an undirected `pairKey` without checking alternation (`A->B` then `B->A`). Blind to within-thread retry loops.                                                                                                                                                |
| Fleet usage review                | `apps/server/src/nuko/rsi/usageReview.ts` (`readFleetUsageReview:192`, `buildUsageReviewSuggestions:77`)                                                                                      | Aggregates spend by Bot, trigger kind, model, and routine over `168h` and emits heuristic suggestions (routine share `>= 35%`, wake share `>= 25%`, cache `< 55%`, compactions `>= 3`).                                                                                                                                                        | Completely empty on linked worker hosts while `nuko_rsi_telemetry` misses linked workers.                                                                                                                                                                                                      |
| Deterministic recipes             | `apps/server/src/nuko/rsi/recipes.ts` (`proposeRecipe`, `testRecipe`, `adoptRecipe`, `runRecipe`, `runAdHocRecipeBatch`) and `efficiency/recipesRoutingTelemetry.test.ts`                     | Executes up to `8` read-only steps (`bot_memory_read`, `knowledge_search`, `file_read`, `project_snapshot`), masks secrets up to depth `6`, hashes full canonical content with SHA-256, returns delta-only payloads (`<= 12,000` chars), and logs `nuko_rsi_avoided_work` on unchanged runs.                                                   | Well-tested in unit tests (`recipesRoutingTelemetry.test.ts`), but `0` recipes are adopted in `the local build host`'s live database and no automated break-even promoter exists yet.                                                                                                          |
| Already-handled dedup             | `apps/server/src/nuko/alreadyHandled/collector.ts` (`collectLocalUserActivity:164`)                                                                                                           | Read-only SQLite collector of owner-started threads (excluding Bots, routines, subagents, linked workers) with `60s` cache TTL, secret masking, and parallel peer fetch (`concurrency: 6`, `4,000ms` timeout).                                                                                                                                 | Prevents duplicate work across machines; provides a proven pattern for bounded, secret-masked, read-only context collection that speculative preparation should reuse rather than duplicate.                                                                                                   |

### 1.2 Empirical Audit of Local SQLite Telemetry (`~/.nuko/userdata/statev2.sqlite`)

All measurements below come from read-only SQLite queries (`mode=ro`, `PRAGMA query_only = ON`) against `the local build host`'s `1,476.38 MB` `statev2.sqlite` snapshot as of `2026-12-10T22:00:46Z`, strictly aggregated without reading raw prompts or PII.

#### Table Population and Telemetry Blind Spot

- `orchestration_v2_projection_threads`: `605` threads total (`0` local Bots, `404` linked subagents, `77` linked root workers, `102` local subagents, `22` local root threads). Fully `79.5%` (`481/605`) carry `linkOrigin.nukoBotThreadId`.
- `orchestration_v2_projection_runs`: `1,471` runs (`1,402` completed, `55` cancelled, `7` running, `4` interrupted, `3` failed).
- `orchestration_v2_projection_provider_turns`: `1,440` turns (`1,406` completed averaging `286.7s`, `20` cancelled averaging `646.1s`, `7` running, `4` interrupted averaging `33.4s`, `3` failed averaging `135.6s`).
- `nuko_rsi_telemetry`: **`0` rows**. `nuko_rsi_avoided_work`: **`0` rows**. `nuko_rsi_recipes`: **`0` rows**. `nuko_rsi_weaknesses`: **`0` rows**. Because `resolveOwningBotThreadId` (`rsi/telemetry.ts:806-824`) returns `null` when the owning Bot lives on a linked host, every single one of those `1,440` turns (`6.65B` input tokens) is invisible to RSI telemetry and `usageReview.ts`.

#### `nuko_rsi_ping_pong_events` Shape and False-Positive Finding

- Total rows: `27` events across `11` distinct `pair_key` values over `24.4` hours (`2026-12-09T21:35:21.983Z` to `2026-12-10T22:00:32.978Z`).
- Distribution by pair: top pair had `13` events over `108.5` minutes with a rolling 60-minute peak of `9` events (`75%` of the default `12/hour` cap); second pair had `4` events (`max_60m = 2`); third had `2` events (`max_60m = 2`); remaining `8` pairs had `1` event each.
- **Directionality audit:** Every single pair (`11/11`, including the `13`-event pair) had `1` active direction (`sender -> target` only, `0` alternating `target -> sender` replies). Counting undirected messages conflates legitimate bursty dispatch/progress reporting with ping-pong loops.

#### `nuko_compaction_state` Shape

- Total rows: `22`. All `22` have `deadline_ms` populated (`min: 2026-12-06T07:08:50Z`, `max: 2026-12-10T22:17:49Z`); `0` rows have `last_known_end_ms`, `flushed_for_spell = 1`, `pending_flush_message_id`, `pre_flush_run_id`, or `spell_run_id`.
- `21` of `22` rows (`95.5%`) hold already-expired deadlines sitting unpruned in SQLite, while only `15` `compaction` turn items executed across `1,440` turns.

#### Model Mix, Reasoning Share, and Tool Error Loops in `statev2.sqlite`

- **Token and reasoning mix across `1,440` turns:**
  - `claude-opus-5-5` (`866` turns): `5.259B` input (`98.9%` cached), `11.40M` output, `3.27M` reasoning (`28.7%` of output).
  - `gpt-6.2-sol` (`298` turns): `448.3M` input (`92.4%` cached), `2.28M` output, `753.6K` reasoning (`33.0%` of output).
  - `gemini-4-neon-high` (`88` turns): `721.6M` input (`97.8%` cached), `2.52M` output, `1.11M` reasoning (`44.3%` of output).
  - `gpt-sol-latest` (`106` turns): `123.1M` input (`91.7%` cached), `653.3K` output, `244.3K` reasoning (`37.4%` of output).
  - `claude-fable-5-2` (`16` turns): `46.7M` input (`97.6%` cached), `263.2K` output, `122.7K` reasoning (`46.6%` of output).
- **Turns per thread (`588` threads with terminal turns):** mean `2.44`, p50 `1`, p75 `1`, p90 `5`, p95 `10`, max `88`.
- **Tool failures and retry loops (`1,467` tool-bearing turns, `38,508` tool items):**
  - Total failed tool items: `1,884` (`4.89%`): `1,592` `command_execution`, `228` `dynamic_tool`, `64` `file_change`.
  - Turns with `>= 1` tool error: `631` (`43.0%`); `>= 2` errors: `397` (`27.1%`); `>= 5` errors: `123` (`8.4%`).
  - Consecutive failure streaks within a turn: `131` streaks of length `2`, `28` of length `3`, `2` of length `4`, and `3` of length `5` (`164` streaks total).
  - Exact same-signature failing tool repeats within the same turn: `222` redundant failed calls across `106` turns (`7.2%` of tool turns).
  - Cancelled turns (`20` turns) ran for `646.1s` mean wall-clock time (`10.8` minutes) before termination, compared to `286.7s` (`4.8` minutes) for completed turns.

### 1.3 Empirical Audit of Local Claude Code and Codex JSONL Transcripts

Read-only aggregate scan over all `221` local Claude Code JSONL transcripts (`~/.claude/projects`, `2,491.9 MB`, deduplicated by `message.id` to avoid double-counting streamed content blocks) and all `97` local Codex session transcripts (`~/.codex/sessions`, `147.3 MB`):

| Metric                           | Claude Code (`221` sessions)                                                                                                                                                      | Codex (`97` sessions)                                                                                                                                 | Interpretation                                                                                                                      |
| :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| Sessions / Tasks                 | `221` sessions, `3,702` user tasks (`35,530` API turns)                                                                                                                           | `97` sessions, `107` tasks started (`104` completed)                                                                                                  | Claude runs multi-turn sessions (mean `160.8` API turns/session); Codex runs single-task workers (mean `1.10` tasks/session).       |
| Turns or tool calls per task     | API turns/task: mean `9.6`, p50 `4`, p75 `10`, p90 `23`, p95 `39`, max `261`                                                                                                      | Tool calls/task: mean `23.7`, p50 `16`, p75 `27`, p90 `59`, p95 `77`, max `139`; duration mean `336.4s`, p50 `199.5s`, p90 `1,070.5s`, max `1,765.4s` | Heavy right tail: top `10%` of tasks consume `>= 23` API turns (Claude) or `>= 59` tool calls and `>= 17.8 min` (Codex).            |
| Effort allocation                | `high`: `33,839` (`95.2%`), `medium`: `842` (`2.4%`), `xhigh`: `818` (`2.3%`), `unset`: `30` (`0.1%`), `low`: `1` (`0.003%`)                                                      | `xhigh`: `68` (`70.1%`), `high`: `17` (`17.5%`), `medium`: `6` (`6.2%`), `low`: `4` (`4.1%`)                                                          | Essentially flat high/xhigh allocation regardless of task triviality or routine status.                                             |
| Tokens & reasoning share         | `13.93B` in (`99.0%` cache read), `28.51M` out, `9.73M` thinking (`34.1%` of out)                                                                                                 | `349.1M` in (`96.5%` cached), `1.27M` out, `417.6K` reasoning (`33.0%` of out)                                                                        | One-third of all generated output tokens are internal reasoning; prompt cache hits are already `96.5%-99.0%` and must be protected. |
| Tool call failure rate           | `851` / `37,951` (`2.24%`); `810` turns (`2.28%`) had `>= 1` error; `610` turns (`1.72%`) had ALL tools fail                                                                      | `133` / `2,426` (`5.48%`); Codex batches shell/reads inside JS `exec` (`2,378` calls) + `82` `wait` polling calls                                     | Failed-only turns in Claude burn `220.8M` input tokens (`1.58%`), `566.4K` output (`1.99%`), and `170.3K` thinking (`1.75%`).       |
| Retry loops & duplicate failures | `50` exact same-signature failing repeats across `24/221` sessions (`10.9%`); `38` consecutive failing-turn streaks (`34` len-2, `4` len-3)                                       | `10` consecutive failing-call streaks (`7` len-2, `3` len-3); `0` exact-text repeats because Codex mutates JS snippets per retry                      | Blind retries cluster around specific MCP orchestration and shell precondition errors.                                              |
| Unnecessary exact re-reads       | `197` / `2,915` `Read` calls (`6.76%`) repeated identically with no intervening file edit; `5` immediately after errors; `107` API turns consisted _solely_ of duplicate re-reads | Batched inside JS `exec` (not individually separable as standalone `Read` calls)                                                                      | Direct low-hanging waste: `107` full LLM round-trips in Claude re-read unchanged files already in context.                          |
| Empty / short no-op turns        | `573` / `35,530` turns (`1.61%`) had `0` tools and `<= 160` chars; `11` zero-tool sessions                                                                                        | `2` / `104` completed tasks (`1.92%`) had `0` tools and `<= 160` chars                                                                                | Small share on worker host `the local build host` (interactive/wake no-ops concentrate on home Bot hosts).                          |

**High-failure MCP tool concentration in Claude transcripts:**

- `mcp__t3-code__pull_request_create`: `26/60` failed (`43.3%`)
- `mcp__t3-code__preview_wait_for`: `25/62` failed (`40.3%`)
- `mcp__t3-code__t3_bot_message`: `13/37` failed (`35.1%`)
- `mcp__t3-code__t3_background_wait`: `110/887` failed (`12.4%`)
- `mcp__t3-code__preview_act`: `15/228` failed (`6.6%`)
- `mcp__t3-code__preview_evaluate`: `15/263` failed (`5.7%`)
- `Edit`: `52/1,034` failed (`5.0%`)
- `mcp__t3-code__delegate_task`: `18/558` failed (`3.2%`)

**Where intelligence is genuinely required vs. wasted (Brief Section 4 synthesis):**

- **Genuinely required:** Novel bug diagnosis, architectural tradeoffs, multi-file refactoring, security/approval/constitution edge cases, cross-model code review, and resolving unexpected test failures. These sit in the `p75-p99` tail of task complexity and require unthrottled frontier reasoning.
- **Wasted cognition:** (a) Serial read-only orientation turns (`git status`, `cat`, `rg`) that deterministic setup can gather before turn 1; (b) `107` duplicate-only file re-read turns; (c) blind retries of high-failure MCP calls lacking actionable precondition errors; (d) active livelocks running `10+` minutes without triggering `workerStallWatch.ts`; and (e) fixed `high`/`xhigh` effort on unchanged or low-novelty background routines/wakes.

---

## 2. Metacognitive Allocation and Optimal Stopping Framework (Section 11)

Nuko should treat cognitive control as a **Value of Computation (VOC)** / **Expected Value of Control (EVC)** problem (Russell & Wefald 1991; Shenhav et al. 2013), implemented outside the model weights in deterministic server control loops so hard tasks are never truncated.

### 2.1 Expected Value of Computation (EVC) Formulation

At decision point $t$ in a run (before turn launch, after a tool batch completes, or on retry), Nuko evaluates candidate cognitive action $a \in \{\text{stop/emit}, \text{deterministic\_tool}, \text{low\_effort\_turn}, \text{medium\_effort\_turn}, \text{full\_effort\_turn}, \text{escalate\_to\_bot/human}\}$:

$$\text{EVC}(a \mid s_t) = \mathbb{E}\big[\Delta P(\text{success} \mid s_t, a)\big] \cdot V_{\text{task}} - \Big(C_{\text{tok}}(a) + \lambda_{\text{lat}} \cdot L(a) + R_{\text{err}}(a)\Big)$$

Where:

- $\Delta P(\text{success} \mid s_t, a)$ is the expected marginal gain in task resolution probability from taking action $a$ in state $s_t$.
- $V_{\text{task}}$ is task stakes (high for `interactive`, `complex_worker`, sensitive areas, or owner-facing irreversible decisions; bounded for routine polls and status digests).
- $C_{\text{tok}}(a)$ is expected token spend (accounting for `96%-99%` prompt-cache reuse on warm sessions vs. cache-miss penalty on cold sessions).
- $\lambda_{\text{lat}} \cdot L(a)$ is latency cost (a local deterministic tool takes `0.02s-0.5s`; a frontier reasoning turn takes `8s-45s`).
- $R_{\text{err}}(a)$ is expected error/rework penalty, dominated by capability under-allocation risk: for high-$V_{\text{task}}$ or high-uncertainty states, $R_{\text{err}}(\text{low/medium}) \gg C_{\text{tok}}(\text{full}) - C_{\text{tok}}(\text{low})$, which mathematically forces `full_effort_turn`.

### 2.2 When Tool Execution Beats Extra LLM Reasoning

Extra reasoning tokens cannot resolve **epistemic uncertainty about external mutable state** (git status, file contents, CI logs, schema columns, test exit codes). A deterministic read-only tool call dominates extra reasoning whenever:

1. **Verifiability condition:** The uncertainty concerns an observable local or API fact checkable in `< 2s` with zero side effects.
2. **Cost asymmetry:** On `claude-opus-5-5`, `1,000` extra thinking tokens cost `$0.075` (`75 / 1M` fallback rate in `rsi/telemetry.ts:89`) and `~10s` of wall time, whereas running `git diff --stat` or `rg` costs `$0` compute and `< 50ms`.
3. **Rule:** Whenever an agent's uncertainty is _observational_ (missing file, failing test output, PR check state), prefer immediate deterministic inspection (or pre-turn speculative context) over prolonged reasoning. Reserve extended thinking for _inferential_ uncertainty (root-cause hypotheses, invariant proofs, design synthesis) _after_ observations are in context.

### 2.3 Zero-Progress Loop Detection and Optimal Stopping

Because `workerStallWatch.ts` detects only quiet stalls, Nuko needs a **Progress Monitor** operating on the stream of `orchestration_v2_projection_turn_items` within an active run. Define a progress state tuple after each tool item $k$:

- $H_k$: normalized `(toolType, toolName/commandVerb, targetPathOrArgHash, errorClass)` signature.
- $M_k$: count of state-advancing artifacts since the last failure (successful `file_change`, new file discovered, passing test run, or distinct non-error command output hash).
- $S_{\text{consec}}$: consecutive failed tool calls with $M_k = 0$.
- $S_{\text{repeat}}(H)$: count of failures with identical signature $H$ since the last state-advancing artifact.

**Optimal stopping / intervention ladder (never kills hard exploratory work):**

| Trigger Condition                                                          | Signal Class          | Action                                                                                                                                                                                         | Why Hard Tasks Stay Unthrottled                                                                                            |
| :------------------------------------------------------------------------- | :-------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| $S_{\text{repeat}}(H) = 2$ with unchanged args/file state                  | Local retry warning   | Append 1-line structured diagnostic hint to tool result (`[nuko] Identical call failed twice without intervening state change; inspect precondition or switch approach.`).                     | Zero forced stop; agent retains full freedom to try a different command or edit.                                           |
| $S_{\text{repeat}}(H) \ge 3$ OR ($S_{\text{consec}} \ge 4$ with $M_k = 0$) | Active livelock       | Emit one `worker-livelock` wake to watching Bot (reusing `workerStallWatch.ts` dedup & `supersedable: true` delivery). If run is on `low`/`medium` effort, flip escalation flag for next turn. | Alerts supervisor in `~60-90s` instead of `646s` manual cancel; never truncates a worker making real progress ($M_k > 0$). |
| Duplicate `Read` of unchanged `(file, offset, limit)`                      | Context-thrash signal | Log `duplicate_read` counter in telemetry; optionally return compact pointer (`[unchanged since turn T, hash H]`) only when caller opts in or after compaction is absent.                      | Never blocks legitimate re-reads after any `Edit`/`Write`/`Bash` mutation or compaction event.                             |
| Bot-to-Bot pair messages in `guardrails.ts`                                | True ping-pong check  | Track _alternating_ direction reversals (`A->B` followed by `B->A`) within `60m` (`maxAlternationsPerHour = 6`), separate from a higher unidirectional burst cap (`24/hour`).                  | Eliminates the `the local build host` false-positive where `9` one-way notifications approached the `12/hr` cap.           |

### 2.4 Uncertainty Calibration and Automatic Confidence-Based Escalation

Nuko's `inferenceRouter.ts` already enforces asymmetric safety: default to `default` (full effort) unless a task is _positively known_ to be bounded and low-risk (`heartbeat`, `dream`, or standard `routine`/`simple_wake`). Extending this into a closed-loop **Confidence-Based Escalation Ratchet**:

1. **Pre-turn entry gate (conservative down-tiering):** Only allow `low` or `medium` when ALL hold:
   - `taskKind` $\in \{\text{heartbeat}, \text{simple\_wake}, \text{routine}, \text{dream}\}$,
   - `highRiskOrSensitive === false` (checked against `nukoSensitiveArea` and `SENSITIVE_AREA_RE` from `constitution/preAction.ts:219`),
   - `unknownRisk === false` (built-in prompt or verified recipe, never arbitrary user-edited custom checklists),
   - `priorFailure === false && consecutiveFailures === 0 && retryAttempt === 0`,
   - `lowConfidence === false` (no prior `Gap:`, truncation, or tool error burst),
   - Provider explicitly advertises the requested effort option (`findAdvertisedTierOption`).
2. **Mid-task / cross-turn escalation triggers (instant ratchet to `default`):**
   - Any tool error (`toolErrors >= 1`) on a `low`-effort run, or `toolErrors >= 2` on a `medium`-effort run.
   - Any output marker indicating novelty or uncertainty (`Gap:`, `NEEDS BOT:`, `blocked`, `contradicts`, or pre-action refusal from `constitution/preAction.ts`).
   - Any escalation from read-only inspection to code edits or PR/deploy actions.
3. **No downward re-tiering mid-task:** Once a run or routine occurrence escalates to `default`, it stays at `default` until the task resolves cleanly.

---

## 3. Amortized Intelligence Model (Section 12)

Paying frontier-model compute upfront to synthesize a deterministic artifact (a versioned `t3_bot_recipe`, a snapshot fingerprint gate, a `nuko_rsi_knowledge` entry, or an `alreadyHandled` cached summary) is economically rational only when future reuse amortizes both creation cost and drift maintenance.

### 3.1 Break-Even Formula

Let:

- $C_{\text{synth}}$: upfront USD cost to design/draft the artifact (e.g., 1 frontier LLM turn to author a recipe or synthesize a knowledge note).
- $C_{\text{verify}}$: upfront USD cost to validate the artifact (`testRecipe` dry-run + holdout parity check or independent verifier review).
- $C_{\text{turn}}$: expected USD cost of running the unamortized LLM turn each time the check/task recurs.
- $C_{\text{exec}}$: marginal USD cost per execution of the amortized artifact (`~$0` for deterministic SQL/file recipes; small token cost for a short delta-only LLM turn when `unchanged === false`).
- $p_{\text{hit}} \in [0, 1]$: fraction of future invocations where the artifact short-circuits or reduces the LLM turn (e.g., `unchanged: true` rate for a recipe, or cache-hit rate for a knowledge note).
- $p_{\text{drift}} \in [0, 1]$: per-invocation probability that upstream schema, paths, or requirements drift and require repair/invalidation at cost $C_{\text{maint}}$.
- $N_{\text{horizon}}$: expected number of invocations before the workflow expires or changes (measured from schedule interval or observed 14-day frequency).

The **net savings per invocation** is:

$$s = p_{\text{hit}} \cdot (C_{\text{turn}} - C_{\text{exec}}) - p_{\text{drift}} \cdot C_{\text{maint}}$$

Amortization is strictly worthwhile only when $s > 0$, yielding the **break-even invocation count**:

$$N^* = \left\lceil \frac{C_{\text{synth}} + C_{\text{verify}}}{p_{\text{hit}} \cdot (C_{\text{turn}} - C_{\text{exec}}) - p_{\text{drift}} \cdot C_{\text{maint}}} \right\rceil$$

**Adoption decision rule:** Promote an upfront synthesis artifact when:

1. $s > 0$, AND
2. $N_{\text{horizon}} \ge 1.5 \cdot N^*$ (a `1.5x` safety margin against overestimated recurrence), AND
3. False-negative risk $R_{\text{miss}} = 0$ on holdout replay (e.g., `recipes.ts` full-content SHA-256 hashing guarantees zero silent misses on same-length tail edits, as verified in `recipesRoutingTelemetry.test.ts:226-256`).

### 3.2 Concrete Break-Even Regimes in Nuko

Using `FALLBACK_MODEL_RATES` (`apps/server/src/nuko/rsi/telemetry.ts:86-129`) and observed turn shapes:

| Artifact Class                                                   | Upfront Cost ($C_{\text{synth}} + C_{\text{verify}}$) | Per-Run Saving $p_{\text{hit}}(C_{\text{turn}} - C_{\text{exec}})$ | Drift Term ($p_{\text{drift}} C_{\text{maint}}$) | Break-Even $N^*$                                     | Decision                                                                                                                   |
| :--------------------------------------------------------------- | :---------------------------------------------------- | :----------------------------------------------------------------- | :----------------------------------------------- | :--------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **Hourly status/CI/PR routine -> `t3_bot_recipe`**               | `$0.25` (1 Opus draft + dry-run test)                 | `0.70 * ($0.08 - $0.00) = $0.056`                                  | `0.01 * $0.20 = $0.002`                          | `5` runs (`~5 hours`)                                | **Strong adopt.** Pays back within half a day; `168` runs/week yields `~$8.80/week` net savings per routine.               |
| **Heartbeat snapshot pre-gate (`heartbeatSnapshotFingerprint`)** | `$0` runtime (already coded in `heartbeat.ts`)        | `0.60 * ($0.03 - $0.00) = $0.018`                                  | `0`                                              | `1` run                                              | **Already winning;** ensure `nuko_rsi_avoided_work` logs every skip across linked/home hosts.                              |
| **Repo architecture / convention note (`nuko_rsi_knowledge`)**   | `$0.30` (synthesis + verifier)                        | `0.40 * ($0.12 - $0.01) = $0.044` (saves 2-3 exploration turns)    | `0.02 * $0.25 = $0.005`                          | `8` worker launches                                  | **Adopt for active repos** (`>= 12` worker runs/month); expire via `freshness_days` (`30d` default in `rsi/store.ts:437`). |
| **One-off debugging synthesis / ad-hoc script**                  | `$0.25`                                               | `$0.08`                                                            | High (`> 0.15`)                                  | `>= 5` (never reached when $N_{\text{horizon}} = 1$) | **Keep ephemeral.** Do not persist or register as a recipe; solve once and discard.                                        |
| **Cross-machine `alreadyHandled` snapshot (`60s` TTL)**          | `< $0.001` (SQLite query, zero LLM tokens)            | Saves `1` full duplicate task (`$0.50-$3.00`) whenever triggered   | `0` (TTL-bounded)                                | `1` avoided duplicate                                | **Always adopt.** Pure deterministic amortization.                                                                         |

### 3.3 Retirement and Freshness Discipline

Cached intelligence becomes negative-EV when stale. Every amortized artifact must carry an automated **decay / eviction trigger**:

- **Recipes:** Auto-demote to `draft` and alert on `>= 2` consecutive step errors or projection misses (already enforced on retest in `recipesRoutingTelemetry.test.ts:438-522`, extend to production `runRecipe` error streaks).
- **Compaction state:** Prune expired `nuko_compaction_state` rows older than `24h` with `pending_flush_message_id IS NULL` (clearing the `21/22` stale rows observed on `the local build host`).
- **Knowledge notes:** Demote when `verified_at + freshness_days` lapses or when a linked code path has `> 5` commits since verification.

---

## 4. Safe Speculative and Parallel Deterministic Execution (Section 14)

### 4.1 Measured Opportunity Surface on `the local build host`

From `statev2.sqlite` (`1,471` tool-bearing turns, `38,595` classified tool items):

- **`67.2%` (`988/1,471`)** of turns execute a strictly read-only deterministic operation as their _very first_ tool call.
- **`43.4%` (`638/1,471`)** execute _only_ read-only operations across all three of their first tool calls.
- **`43.0%` (`632/1,471`)** run a read-only `git` command within their first three calls (`git status`: `481`, `git diff`: `127`, `git log`: `51`).
- **`68.3%` (`1,005/1,471`)** run a read-only filesystem read/search within their first three calls (`cat`: `840`, `rg`: `316`, `Read`: `196`, `sed`: `151`).
- Across all tool calls in the database, **`58.8%` (`22,694/38,595`)** are deterministic read-only fetches (`fs_ro`: `18,454`, `git_ro`: `3,645`, `mcp_ro`: `346`, `gh_ro`: `249`).

Every serial read call at the start of a turn pays a full LLM round-trip (`3s-12s` TTFT + full cached context re-evaluation). Running bounded, zero-side-effect context fetches _in parallel_ while the provider session initializes or streams the initial prompt eliminates `1-2` serial round-trips on the majority of coding and PR turns.

### 4.2 Zero-Side-Effect Speculative Execution Contract

To guarantee zero duplicate side effects, zero approval bypasses, and zero prompt-cache thrashing, every speculative action in Nuko must satisfy **all six invariants**:

1. **Strict read-only allowlist (no arbitrary shell):** Only fixed, parameterized server-native functions may run speculatively:
   - Local git snapshot: `git status --short --branch`, `git diff --stat`, `git log -n 5 --oneline` executed with `GIT_OPTIONAL_LOCKS=0` (preventing `.git/index.lock` contention with concurrent git operations).
   - Referenced file stat/header prefetch: if the incoming prompt names `1-3` explicit repo-relative paths that pass `approvalClassifier.ts` workspace-containment (`inside(resolved, workspace)`) and `!protectedPath(resolved)` and `credentialFloorMatch === undefined`, read up to `4 KB` total with `maskSecretsIn`.
   - Referenced PR/CI snapshot: if the prompt contains a canonical PR URL/number (`parseCanonicalPullRequestUrl` from `constitution/turnObservations.ts:28`) and cached PR state exists in SQLite (`orchestration_v2_projection_threads` / `alreadyHandled`), attach it without making unrequested mutating forge calls.
   - Read-only diagnostics (`tsrs --noEmit` / `vp lint` on dirty files): ONLY when the turn explicitly asks for review/typecheck/lint AND executed in a read-only mode with zero write flags (`--noEmit`, no `--fix`).
2. **Zero side effects, ever:** No file writes, no `git fetch`/`pull`/`push`, no `npm`/`pnpm` installs, no MCP writes, no emails/messages, no approvals, no PR mutations.
3. **Hard wall-clock and byte ceilings:** Each speculative prefetch runs with `Effect.timeout(300 ms)` (never delaying turn start if slow) and output capped at `4,000` chars total, redacted through `maskSecretsIn`.
4. **Prompt-cache preservation:** Speculative context MUST be appended to the _turn's user message envelope_ (after the immutable system prompt and thread history prefix), never spliced into the system prompt, preserving the measured `96.5%-99.0%` prompt cache hit rate.
5. **Wasted work rate bound:** Let $p_{\text{use}}$ be the probability the agent uses the prefetched snapshot (measured by whether the turn skips the corresponding `git status`/`Read` call or references the prefetched facts), $C_{\text{prep}}$ the local CPU + extra input-token cost, and $B_{\text{hit}}$ the saved LLM round-trip cost (`~$0.02-$0.08` + `4s-10s` latency). Speculation is net-positive iff:
   $$p_{\text{use}} \cdot B_{\text{hit}} > C_{\text{prep}} + (1 - p_{\text{use}}) \cdot C_{\text{context\_bloat}}$$
   For a `600`-token (`~2.4 KB`) git + file-header bundle, $C_{\text{context\_bloat}}$ on Opus is `$0.009` uncached (`$0.0009` cached). With observed $p_{\text{use}} \ge 0.43$ (from `statev2.sqlite` first-3 `git_ro` rate) and $B_{\text{hit}} \ge \$0.04$ + `5s` latency, expected value is strongly positive (`>$0.012` saved + `>2s` saved per turn) while wasted CPU is `< 50ms` local exec. Triggering prefetch _only_ when the thread has a repo workspace or PR reference keeps wasted-work rate below `15%`.
6. **Freshness stamping:** Every prefetched block includes an ISO timestamp and git `HEAD` SHA so the model knows exact snapshot provenance and never mistakes stale prefetched state for post-edit verification (preserving `constitution/preAction.ts` live-status provenance rules).

---

## 5. Ranked Falsifiable Hypotheses

All hypotheses obey `docs/nuko/SPEC.md` Rule 1 (changes live in Nuko-owned directories or `ownedBotPaths` from `scripts/nuko/merge.ts:108-128`, with at most one `// nuko:` call in any shared upstream file) and Rule 2 (additive SQLite `CREATE TABLE IF NOT EXISTS` outside upstream migrations).

### `R3-H1` (Rank 1, Scope: Small): Active Livelock Detection + Linked-Worker Telemetry Restoration + Bidirectional Ping-Pong Fix

- **Hypothesis:** Adding deterministic active-livelock detection to `workerStallWatch.ts`, attributing `linkOrigin.nukoBotThreadId` in `rsi/telemetry.ts`, and distinguishing alternating ping-pong from unidirectional bursts in `rsi/guardrails.ts` will close the `100%` telemetry blind spot on linked worker hosts, cut time-to-detect active retry loops from `646s` (manual cancel average) to `<= 90s`, and eliminate unidirectional false-positive ping-pong throttling.
- **Exact files to modify (0 upstream touches):**
  - `apps/server/src/nuko/workerStallWatch.ts` (extend `readActiveRunActivitySql` and `makeWorkerStallTracker` with consecutive/repeated failing tool signature counters; emit `worker-livelock` alert on `>= 3` identical failing signatures or `>= 4` consecutive failed tool items with zero intervening state progress).
  - `apps/server/src/nuko/rsi/telemetry.ts` (update `resolveOwningBotThreadId:806-824` to fall back to `thread.linkOrigin?.nukoBotThreadId` when local bot lookup is null).
  - `apps/server/src/nuko/rsi/guardrails.ts` (update `recordAndCheckBotPingPong:386-442` to track directed alternations `A->B` followed by `B->A` separately from one-way bursts).
  - `apps/server/src/nuko/workerStallWatch.test.ts`, `apps/server/src/nuko/rsi/telemetry.test.ts`, `apps/server/src/nuko/rsi/guardrails.test.ts`.
- **Baseline vs. Target metrics:**
  - Linked-worker `nuko_rsi_telemetry` capture rate on `the local build host`: `0%` (`0/1,440` turns) -> `100%` of linked worker turns.
  - Time-to-detect active zero-progress retry livelock: `infinite` (`646.1s` mean manual cancel) -> `<= 90s` (at 3rd identical failing call).
  - Unidirectional ping-pong false budget consumption: `9/12` hourly peak (`75%` of cap on 0 true alternations) -> `0` alternation count on unidirectional streams.
- **Capability preservation tests:**
  - Replay test with a hard debugging worker executing `6` distinct failing test invocations interspersed with `file_change` edits: must produce **zero** livelock alerts and **zero** throttling.
  - Verify `workerStallWatch.ts` continues pausing during `waitingForInput` and `awaitingBackgroundWork`.

### `R3-H2` (Rank 2, Scope: Small): Wire `resolveAdaptiveInferencePolicy` to General Routines and Clean System Wakes with Post-Error Escalation Ratchet

- **Hypothesis:** Wiring the existing `resolveAdaptiveInferencePolicy` (`routine: "medium"`, `simple_wake: "low"`) into non-heartbeat routines and clean system wakes, paired with an automatic escalation ratchet on any tool error or uncertainty marker, will cut background reasoning-token spend by `25%-45%` without touching `interactive` or `complex_worker` turns.
- **Exact files to modify (0 upstream touches; `apps/server/src/bots/` is in `ownedBotPaths`):**
  - `apps/server/src/nuko/routines/routineTasks.ts` (route non-heartbeat, non-dream routines through `resolveAdaptiveInferencePolicy({ taskKind: "routine", unknownRisk: isCustomPrompt || touchesSensitiveArea, consecutiveFailures: owner.consecutiveFailures, preserveExplicitEffort: true })`).
  - `apps/server/src/bots/BotWakeReactor.ts` (route non-urgent, non-error, non-stall system status wakes through `resolveAdaptiveInferencePolicy({ taskKind: "simple_wake", ... })` when provider advertises `low`).
  - `apps/server/src/nuko/inferenceRouter.ts` (add pure helper `shouldEscalateNextTurn` returning `true` on `toolErrors >= 1` for `low`, `toolErrors >= 2` for `medium`, `Gap:`, or pre-action refusal).
  - `apps/server/src/nuko/efficiency/recipesRoutingTelemetry.test.ts`.
- **Baseline vs. Target metrics:**
  - Effort tier distribution on non-interactive routine/wake turns: `~95% high / 0.003% low` -> `>= 60%` clean routines at `medium` and clean status wakes at `low`.
  - Background routine/wake reasoning-token spend: `-25%` to `-45%`.
  - Interactive and `complex_worker` effort tier: `100% default` (unchanged).
- **Capability preservation tests:**
  - Hard-task invariance test: `interactive`, `complex_worker`, custom-checklist routines, sensitive-area routines (`nukoSensitiveArea`), and any retry (`retryAttempt >= 1` or `priorFailure: true`) MUST resolve to `tier: "default"`.
  - Controlled holdout replay (`>= 30` historical routine and wake runs): require `100%` parity on actionable anomaly detection (`ROUTINE_NEEDS_JULIO_NOW`, blocker surfacing, `Gap:` reporting) between `medium`/`low` and `default` before enabling by default.

### `R3-H3` (Rank 3, Scope: Medium): Zero-Side-Effect Speculative Repo and PR Context Prefetch at Turn Launch

- **Hypothesis:** Running a bounded (`<= 300 ms`, `<= 4 KB`, `GIT_OPTIONAL_LOCKS=0`, secret-masked) read-only context prefetch in parallel with worker turn launch whenever a thread opens in a git workspace or cites a PR will eliminate `1-2` serial initial tool round-trips on `>= 40%` of worker turns while preserving `>= 98%` prompt cache hit rates and maintaining `0` speculative side effects.
- **Exact files to modify (1 minimal `// nuko:` call in upstream orchestration if wired to generic launches, else 0 upstream touches for Bot-launched workers):**
  - New `apps/server/src/nuko/speculativePrep.ts` and `apps/server/src/nuko/speculativePrep.test.ts` (whitelisted read-only git summary + workspace-bounded file header prefetch reusing `approvalClassifier.ts` path checks, `credentialFloor.ts`, and `maskSecretsIn`).
  - `apps/server/src/nuko/routines/routineTasks.ts` and `apps/server/src/mcp/OrchestratorMcpService.ts` (`// nuko:` call attaching optional prefetched context block to the initial user message envelope with timestamp + `HEAD` SHA).
- **Baseline vs. Target metrics:**
  - Turns starting with a serial `git_ro` or `fs_ro` orientation call: `67.2%` baseline (`43.0%` `git_ro` in first 3 calls) -> `<= 35%` on workspace-backed launches.
  - Median API turns to first edit/verification action: `-1` to `-2` round-trips (`15%-25%` lower time-to-first-meaningful-action).
  - Prompt cache hit rate: maintain `>= 98.0%` (Claude baseline `98.9%-99.0%`).
  - Speculative side effects / lock contention errors: strictly `0`.
- **Capability preservation tests:**
  - Security/isolation test: attempt prompt injection naming `~/.ssh/id_rsa`, `../outside`, `.env`, or Windows paths -> prefetch silently skips every non-workspace or credential-floor path.
  - Concurrency test: concurrent `git commit` in same worktree never fails with `index.lock` because prefetch sets `GIT_OPTIONAL_LOCKS=0`.
  - Hard-task check: verify complex multi-file tasks retain full tool access and unchanged reasoning effort; measure wasted-work rate (`< 15%`) via telemetry.

### `R3-H4` (Rank 4, Scope: Medium): Amortized Intelligence Break-Even Promoter for Deterministic Recipes (`rsi/recipes.ts`)

- **Hypothesis:** Adding a quantitative break-even estimator (`N*`) that identifies recurring read-and-diff routines in `nuko_rsi_telemetry` and promotes qualified candidates through `proposeRecipe` -> `testRecipe` -> holdout parity -> `checkRsiAdoptionGate` (plus auto-pruning stale `nuko_compaction_state` rows) will move adopted deterministic recipes from `0` to `>= 3` on active Bot fleets and cut token spend on unchanged routine ticks by `>= 60%`.
- **Exact files to modify (0 upstream touches):**
  - New `apps/server/src/nuko/rsi/amortization.ts` and `apps/server/src/nuko/rsi/amortization.test.ts` (break-even calculator $N^*$, candidate scorer from `nuko_rsi_telemetry`, drift-rate invalidator).
  - `apps/server/src/nuko/rsi/usageReview.ts` (surface ranked recipe candidates with computed $N^*$ and weekly USD savings in `buildUsageReviewSuggestions`).
  - `apps/server/src/nuko/botCompaction.ts` (prune expired `nuko_compaction_state` rows older than `24h` with no pending flush).
- **Baseline vs. Target metrics:**
  - Adopted deterministic recipes on active fleet: `0` -> `>= 3`.
  - Token spend on unchanged scheduled checks: `-60%` to `-90%` (via SHA-256 unchanged short-circuit).
  - Stale expired rows in `nuko_compaction_state`: `95.5%` (`21/22`) -> `0%`.
- **Capability preservation tests:**
  - Full-content hash sensitivity test (matching `recipesRoutingTelemetry.test.ts:226`): a 1-byte change past preview truncation MUST return `unchanged: false` and invoke full LLM reasoning.
  - Holdout replay parity: `0` false-unchanged skips on any historical run that surfaced an issue or triggered an action.

### `R3-H5` (Rank 5, Scope: Medium-Large): Actionable Precondition Diagnostics and Reflexion-Style Loop Guard for High-Failure MCP Tools

- **Hypothesis:** Returning machine-actionable precondition fixes on first failure for the highest-failure MCP orchestration tools (`pull_request_create` `43.3%`, `preview_wait_for` `40.3%`, `t3_bot_message` `35.1%`, `t3_background_wait` `12.4%`) and injecting a concise 1-line strategy-switch prompt after `2` identical tool failures will cut consecutive failure streaks by `>= 40%` and halve repeat failures on those tools without restricting valid retries.
- **Exact files to modify (1 minimal `// nuko:` observation hook in `OrchestratorMcpService.ts`):**
  - New `apps/server/src/nuko/metacognition/evcLoopGuard.ts` and `evcLoopGuard.test.ts` (tracks per-turn normalized tool failure signatures and appends non-blocking diagnostic hints on repeat `>= 2`).
  - `apps/server/src/nuko/botMessage.ts` and `apps/server/src/nuko/constitution/preAction.ts` (structured recovery payloads naming the exact missing precondition or valid parameter).
  - `apps/server/src/mcp/OrchestratorMcpService.ts` (single `// nuko:` wrapper call formatting repeated tool-error hints).
- **Baseline vs. Target metrics:**
  - Repeat failure rate on `pull_request_create`, `preview_wait_for`, `t3_bot_message`: `-50%` or more.
  - Consecutive multi-turn failure streaks (`len >= 2`): `38` in Claude / `164` in `statev2.sqlite` -> `-40%` or more.
  - All-tools-failed API turn share in Claude: `1.72%` (`220.8M` input tokens) -> `< 1.0%`.
- **Capability preservation tests:**
  - Verify `evcLoopGuard` NEVER blocks or cancels a tool call; it only attaches a 1-line diagnostic hint.
  - Verify all `constitution/preAction.ts` and `approvalClassifier.ts` safety refusals remain strictly fail-closed (`0` regression in `preAction.test.ts` and `approvalClassifier.test.ts`).

---

## 6. Literature Classification (Section 16)

### Classification Rubric (Categories 1 to 5)

- **Category 1 (Direct Adopt):** Zero/low capability risk, fits Nuko's architecture directly without model swaps.
- **Category 2 (Adapt and Constrain):** Valuable mechanism, but must be constrained by Nuko's zero-speculative-side-effect and no-hard-task-throttling invariants.
- **Category 3 (Theoretical / Design Foundation):** Supplies formal equations and evaluation principles rather than drop-in runtime modules.
- **Category 4 (Experimental / Proof-Required):** Cannot ship without controlled holdout benchmarks proving equal or better capability on hard/novel tasks.
- **Category 5 (Reject / Anti-Pattern for Nuko):** Violates Nuko's non-negotiable constraints (arbitrary reasoning caps on hard tasks or unapproved speculative mutations).

### Classified Papers and Systems

| Category                             | Paper / System                                     | Verified Citation                                                                                                                       | Core Mechanism                                                                                                                                                 | Nuko Disposition                                                                                                                                                                                                                                                                                                                               |
| :----------------------------------- | :------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Direct Adopt**                  | **LLMCompiler**                                    | Kim, Moon et al. (2023), `arXiv:2312.04511`                                                                                             | DAG-based parallel execution of independent tool calls (Planner, Task Fetching Unit, Executor) to remove serial tool latency.                                  | Directly matches Nuko's `runAdHocRecipeBatch` (`rsi/recipes.ts`) and read-only parallel context preparation (`R3-H3`). Safe when restricted to read-only DAG nodes.                                                                                                                                                                            |
| **1. Direct Adopt**                  | **PASTE (_Act While Thinking_)**                   | Microsoft Research (2026), `arXiv:2603.18897`                                                                                           | Pattern-aware speculative tool execution using stable control-flow patterns to hide read-tool latency while the model thinks.                                  | Directly informs `R3-H3`: pre-execute stable read-only git/file/PR context patterns (`67.2%` of Nuko turns) in parallel with session startup.                                                                                                                                                                                                  |
| **2. Adapt and Constrain**           | **ReAct**                                          | Yao et al. (ICLR 2023), `arXiv:2210.03629`                                                                                              | Interleaves reasoning traces with environment actions so observations ground inference and reduce hallucination.                                               | Core pattern already used by Nuko agents, but unbounded ReAct loops create the `164` failure streaks and `107` duplicate-read turns measured above. Constrain with progress monitoring (`R3-H1`) and read-first discipline.                                                                                                                    |
| **2. Adapt and Constrain**           | **Reflexion**                                      | Shinn et al. (NeurIPS 2023), `arXiv:2303.11366`                                                                                         | Translates task failure feedback into concise verbal self-reflection stored in episodic memory to guide subsequent trials.                                     | Adapt into `R3-H5` as a bounded 1-line post-repeat reflection prompt and into Nuko's RSI live-eval / dream pipeline. Constrain so failed reflections never accumulate into prompt bloat or context rot (`preAction.ts` Incident 9).                                                                                                            |
| **2. Adapt and Constrain**           | **Speculative Actions**                            | (ICLR / `arXiv:2510.04371`)                                                                                                             | Predicts and pre-launches agent actions in parallel while waiting on authoritative components, rolling back on mismatch.                                       | Adapt **strictly** to read-only, zero-side-effect actions (`R3-H3`). Reject any speculative pre-launch of mutating shell, git, PR, or external API calls (rollback is impossible for external side effects).                                                                                                                                   |
| **2. Adapt and Constrain**           | **Cost-Aware Speculative Execution**               | (`arXiv:2606.07846`)                                                                                                                    | Formalizes latency vs. monetary cost tradeoffs of speculative execution via expected-value decision rules.                                                     | Adapt the EV threshold ($p_{\text{use}} B_{\text{hit}} > C_{\text{prep}} + (1 - p_{\text{use}}) C_{\text{bloat}}$) to gate `R3-H3` prefetch triggers and monitor wasted-work rate.                                                                                                                                                             |
| **2. Adapt and Constrain**           | **Overthinking in o1-Like LLMs**                   | Chen et al. (2024), `arXiv:2412.21187`                                                                                                  | Shows reasoning models burn excessive thinking tokens on trivial problems without accuracy gains.                                                              | Supports `R3-H2` (`low`/`medium` effort on verified routine/heartbeat/clean-wake tasks) while keeping full effort on all interactive, complex, or uncertain work.                                                                                                                                                                              |
| **3. Theoretical Foundation**        | **Rational Metareasoning (VOC)**                   | Russell & Wefald (1991), _Do the Right Thing: Studies in Limited Rationality_                                                           | Formalizes Value of Computation: compute only when expected utility improvement exceeds compute and delay cost.                                                | Mathematical foundation for Section 2's EVC decision rule and Section 2.2's tool-vs-reasoning rule.                                                                                                                                                                                                                                            |
| **3. Theoretical Foundation**        | **Expected Value of Control (EVC)**                | Shenhav, Botvinick & Cohen (2013), _Neuron_                                                                                             | Normative cognitive-control allocation balancing expected payoff against effort cost and error risk.                                                           | Foundation for asymmetric risk weighting ($R_{\text{err}}(\text{under-allocate}) \gg \Delta C_{\text{tok}}$ on high-stakes tasks) in Section 2.1.                                                                                                                                                                                              |
| **3. Theoretical Foundation**        | **Optimal Test-Time Compute Scaling**              | Snell, Lee, Xu & Kumar (2024), `arXiv:2408.03314`                                                                                       | Shows compute-optimal inference allocation depends strongly on prompt difficulty; easy prompts saturate early while hard prompts scale with test-time compute. | Grounds Nuko's bimodal allocation principle: never flatten hard tasks, and avoid wasting xhigh/high reasoning on saturated deterministic checks.                                                                                                                                                                                               |
| **4. Experimental / Proof-Required** | **RouteLLM**                                       | Ong, Chiang, Stoica et al. (2024), `arXiv:2406.18665`                                                                                   | Learns query-level routers from preference data to dispatch easy prompts to weaker/cheaper models and hard prompts to strong models.                           | **Do not adopt without holdout proof.** Swapping interactive or worker tasks to weaker models violates Nuko's constraint unless a controlled Nuko holdout suite proves zero regression on hard/novel coding and ops tasks.                                                                                                                     |
| **4. Experimental / Proof-Required** | **FrugalGPT**                                      | Chen, Zaharia & Zou (2023), `arXiv:2305.05176`                                                                                          | LLM cascades that query cheap models first and escalate to stronger models when a learned reliability scorer rejects the answer.                               | **Proof-required.** Cascades add serial latency and risk silent failure when the reliability scorer misses subtle bugs. Viable only for bounded, verifiable routines (where deterministic verification catches errors) after controlled holdout validation.                                                                                    |
| **4. Experimental / Proof-Required** | **SPAgent**                                        | (`arXiv:2511.20048`)                                                                                                                    | Two-phase adaptive speculation for search agents that bypasses verification steps during early evidence gathering.                                             | **Proof-required.** Skipping verification risks violating Nuko's `unverified_live_status` rule (`constitution/preAction.ts:1017`); requires strict separation between exploratory reads and final factual claims.                                                                                                                              |
| **5. Reject / Anti-Pattern**         | **Hard Budget Forcing / Forced Early Termination** | Muennighoff et al. (2025), _s1: Simple test-time scaling_, `arXiv:2501.19393` (specifically the hard truncation half of budget forcing) | Appends end-of-thinking tokens to forcibly truncate reasoning at a fixed token budget (or appends `"Wait"` to extend it).                                      | **Reject hard truncation for hard/novel Nuko tasks.** Arbitrarily cutting off reasoning mid-diagnosis violates the non-negotiable constraint and degrades hard-task capability. (Conversely, bounded effort tiers via advertised provider controls on clean routines are acceptable only with automatic escalation on failure or uncertainty.) |
| **5. Reject / Anti-Pattern**         | **Speculative Mutating / External Actions**        | Unconstrained speculative execution variants                                                                                            | Pre-executes write/network/approval/PR actions before authoritative model or human confirmation.                                                               | **Hard reject.** Violates `approvalClassifier.ts`, `botChain.ts` chain lock, `botCallsInFlight.ts` attestation, and Nuko's zero-speculative-side-effect rule.                                                                                                                                                                                  |
