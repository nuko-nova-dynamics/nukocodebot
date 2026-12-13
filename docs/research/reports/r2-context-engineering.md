# R2 Report: Information Theory, Context Engineering, and Prompt/Schema Bloat

**Author:** Researcher 2 (Information Theory and Context Engineering), Nuko Research Lab Neon Swarm
**Scope:** Phase 1 Forensic Audit covering Brief Sections 4 (information received vs marginal value), 7 (semantic-preserving context optimization), 15 (context-layer tool-schema and prompt bloat), and 16 (literature classification)
**Repository Baseline:** `5444267458` (`t3/context-engineering-audit`, including `#578`/`#579` nightly dream, `#593` nightly memory cleanup, and `#599` peer user-activity collector)

---

## Executive Summary

Measured across 221 local Claude Code sessions (35,499 API calls) and 97 local Codex sessions (2,587 API calls) on `the local build host`, context inflation in Nuko has two distinct mathematical drivers rather than one:

1. **High cold-start prefix ($C_0$):** Non-subagent Claude sessions start Call #1 at a median of **90,683 tokens** (mean **91,555**; Bot-tagged sessions median **97,506**, mean **98,997**). Subtracting the first user message (median **5,748** estimated tokens), the implicit cold-start prefix (system instructions, workspace rules, skills, and MCP tool schemas) consumes a median of **82,731 tokens** (mean **85,073 tokens**, or **93.5%** of Call #1). On Codex, Call #1 has a median of **37,676 tokens**, of which initial `developer` messages account for **93,462 bytes (~23.4K tokens)**, led by `<skills_instructions>` (**42.5%** of developer bytes, **39,249 bytes/session**). In Nuko's own MCP surface (`apps/server/src/nuko/fixtures/promptSurface.golden.txt`), 71 registered Nuko tools carry **145,595 chars (~36.4K tokens)** of uncompacted `outputSchema` that bypasses `withAdvertisedSchemas`, on top of **50,580 chars (~12.6K tokens)** of `inputSchema` and **19,998 chars (~5.0K tokens)** of descriptions.
2. **Heavy-tail tool-result accumulation ($\Delta$) compounded across turns:** Tool outputs account for **85.7%** of transcript payload bytes in recent Claude sessions (227.21 MB of 265.09 MB) and **80.0%** in Codex sessions (53.68 MB of 67.10 MB). Across 122 Bot-related Claude sessions (16,316 calls), median context grows linearly from **92.2K** (Call #1) to **301.8K** (Call #100) and **453.4K** (Call #200), at a slope of **~1,815 tokens/call**. Because every appended tool result stays in history for all remaining $N - t$ calls, a 200-call session reads ~55M input tokens to produce ~120K output tokens (**0.219%** output/input ratio). In Codex, **1.6%** of `exec` calls (>100 KB) produce **47.9%** of all tool output bytes. In Claude, `Read` image calls (2,108 calls, avg **291.2 KB**) and `mcp__t3-code__preview_snapshot` (107 calls, avg **282.9 KB**) dominate multimodal bloat, while **29.5%** of text `Read` calls re-read a file already loaded in the same session.

**Critical caching constraint:** **99.01%** of Claude input tokens (98.85% in Bot sessions) and **96.45%** of Codex input tokens are served from the prompt-prefix KV cache. Any optimization that rewrites or deletes mid-session history in place breaks prefix caching and converts a 0.1x cached read into a 1.25x cache write. Every optimization in this report operates strictly **before Call #1** (prefix slimming), **at tool-result write time** (differential updates and expandable handles), or **at natural cache-expiry compaction boundaries**, preserving 100% of intelligence, provenance, permissions, and owner corrections.

---

## 1. Empirical Context Composition Breakdown

### 1.1 Static Nuko Prompt and Tool-Schema Surface (Measured from Codebase)

Measured directly from [`promptSurface.golden.txt`](../../../apps/server/src/nuko/fixtures/promptSurface.golden.txt), [`botRules.ts`](../../../apps/server/src/nuko/botRules.ts), [`sessionRules.ts`](../../../apps/server/src/nuko/sessionRules.ts), [`eagerTools.ts`](../../../apps/server/src/nuko/botTools/eagerTools.ts), and [`orchestrationInstructions.ts`](../../../packages/provider-core/src/server/orchestrationInstructions.ts) (using 4 chars/token estimate for JSON/English prose):

| Surface Component                           | Source Symbol / File                                                                                                                                    |           Chars |     UTF-8 Bytes |     Est. Tokens | Notes                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------: | --------------: | --------------: | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static Bot rules (no 1P)                    | `botSessionInstructions()` in [`botInstructions.ts:24`](../../../apps/server/src/bots/botInstructions.ts#L24)                                           |          15,758 |          15,762 |          ~3,939 | 5 Codex chunks (`nuko_bot_rules_base_01..05`)                                                                                                      |
| Static Bot rules (with 1P)                  | `nukoBotRules()` in [`botRules.ts:49`](../../../apps/server/src/nuko/botRules.ts#L49)                                                                   |          16,000 |          16,004 |          ~4,000 | At exact `MAX_SESSION_INSTRUCTIONS_CHARS = 16_000` ceiling ([`promptSurface.test.ts:21`](../../../apps/server/src/nuko/promptSurface.test.ts#L21)) |
| Full Bot session rules (golden fixture)     | `nukoWithSessionRules()` in [`sessionRules.ts:67`](../../../apps/server/src/nuko/sessionRules.ts#L67)                                                   | 16,782 / 17,024 | 16,786 / 17,028 | ~4,195 / ~4,256 | Adds attested prefs, shared rules, tombstones, and RSI block                                                                                       |
| Worker lineage rules (golden)               | `composeWorkerLineageRules()` in [`sessionRules.ts:52`](../../../apps/server/src/nuko/sessionRules.ts#L52)                                              |             295 |             297 |             ~73 | Compact HMAC-verified inherited rules                                                                                                              |
| Orchestration instructions (Claude/Pi)      | `t3CodeOrchestrationInstructions()` in [`orchestrationInstructions.ts:37`](../../../packages/provider-core/src/server/orchestrationInstructions.ts#L37) |           5,214 |           5,218 |          ~1,303 | System prompt append                                                                                                                               |
| Orchestration + tools (Codex native)        | `buildCodexAdditionalContext()` in [`CodexDeveloperInstructions.ts:42`](../../../apps/server/src/provider/CodexDeveloperInstructions.ts#L42)            |           9,480 |           9,484 |          ~2,370 | Includes runtime, browser, device, orchestration sections                                                                                          |
| Orchestration + tools (ACP first prompt)    | `t3AcpPromptWithInstructions()` in [`orchestrationInstructions.ts:93`](../../../packages/provider-core/src/server/orchestrationInstructions.ts#L93)     |           8,412 |           8,416 |          ~2,103 | Injected in user prompt on turn 1                                                                                                                  |
| All 71 Nuko MCP tools (`description`)       | `registeredTools()` in [`promptSurfaceGolden.test.ts:225`](../../../apps/server/src/nuko/promptSurfaceGolden.test.ts#L225)                              |          19,998 |         ~20,000 |          ~5,000 | 59 Bot-facing = 19,070 chars; 12 peer/linked = 928 chars                                                                                           |
| All 71 Nuko MCP tools (`inputSchema`)       | `advertisedJsonSchema()` in [`advertisedJsonSchema.ts:150`](../../../apps/server/src/mcp/advertisedJsonSchema.ts#L150)                                  |          50,580 |         ~50,580 |         ~12,645 | 59 Bot-facing = 38,835 chars; 12 peer/linked = 11,745 chars                                                                                        |
| All 71 Nuko MCP tools (`outputSchema`)      | `McpServer.registerToolkit()` via [`McpHttpServer.ts:1552`](../../../apps/server/src/mcp/McpHttpServer.ts#L1552)                                        |     **145,595** |        ~145,595 |     **~36,399** | **59 Bot-facing = 126,476 chars (~31.6K tok); NOT compacted**                                                                                      |
| Eager 15 Bot tools (`desc` + `inputSchema`) | `NUKO_CORE_EAGER_BOT_TOOLS` in [`eagerTools.ts:10`](../../../apps/server/src/nuko/botTools/eagerTools.ts#L10)                                           |          10,154 |         ~10,154 |          ~2,539 | 3,673 desc + 6,481 inputSchema                                                                                                                     |
| Eager 15 Bot tools (`outputSchema`)         | Same 15 tools                                                                                                                                           |      **35,199** |         ~35,199 |      **~8,800** | **3.5x larger than desc + inputSchema combined**                                                                                                   |
| Deferred 56 Nuko tools (all fields)         | Non-eager subset of 71 tools                                                                                                                            |         183,972 |        ~183,972 |         ~45,993 | Deferred only when `MCP_TOOL_EXPOSURE_HEADER` is sent                                                                                              |

**Largest individual Nuko Bot tool schemas (compact JSON chars):**

| Tool Name              | Eager?    | Description | `inputSchema` | `outputSchema` |  Total |
| ---------------------- | --------- | ----------: | ------------: | -------------: | -----: |
| `t3_bot_routine_save`  | Deferred  |         882 |         4,538 |     **12,602** | 18,022 |
| `t3_bot_routine_watch` | Deferred  |       1,267 |         2,202 |     **12,602** | 16,071 |
| `t3_bot_memory_read`   | **Eager** |         220 |           336 |      **8,074** |  8,630 |
| `t3_bot_routine_list`  | Deferred  |         172 |            64 |      **8,134** |  8,370 |
| `t3_bot_ask`           | **Eager** |         495 |         2,214 |      **5,023** |  7,732 |
| `t3_bot_instructions`  | Deferred  |         697 |         1,603 |      **5,181** |  7,481 |
| `t3_bot_group_message` | Deferred  |         762 |           803 |      **5,530** |  7,095 |
| `t3_bot_approval`      | **Eager** |         325 |           321 |      **6,530** |  7,176 |
| `t3_bot_message`       | **Eager** |         571 |           500 |      **5,267** |  6,338 |
| `t3_bot_propose`       | Deferred  |         408 |           417 |      **5,256** |  6,081 |

Notice the structural surprise: `withAdvertisedSchemas` in [`McpHttpServer.ts:1533-1559`](../../../apps/server/src/mcp/McpHttpServer.ts#L1533-L1559) compacts `inputSchema` using `advertisedJsonSchema(tool)`, yet copies `...options.tool` verbatim, leaving the uncompacted `outputSchema` generated from `tool.success` intact. That single field accounts for **67.4%** of the serialized Nuko tool metadata (**145.6 KB** of **216.2 KB**). Even on the 15 eager tools, `outputSchema` is **35.2 KB (~8.8K tokens)** vs **10.2 KB (~2.5K tokens)** for descriptions and input schemas combined.

### 1.2 Empirical Transcript Forensics on `the local build host`

All measurements below come from read-only Python passes over local JSONL logs in `~/.claude/projects` (221 files, 2.49 GB raw) and `~/.codex/sessions` (97 files, 147.3 MB raw). Claude tool-result events were deduplicated by `tool_use_id` (skipping 8,213 replayed JSONL log rows out of 46,165 events), and assistant usage entries were deduplicated by `message.id`. No private prompts, paths, or PII were logged or copied.

#### Overall Token Economics and Cache Behavior

| Metric                                       | Claude (All 221 Sessions) | Claude (122 Bot-Related) | Claude (Strict 22 Bot-Tagged) |      Codex (All 97 Sessions) |
| -------------------------------------------- | ------------------------: | -----------------------: | ----------------------------: | ---------------------------: |
| Total API calls                              |                    35,499 |                   16,316 |                         3,878 |                        2,587 |
| Mean input tokens / call                     |               **392,448** |              **321,562** |                   **347,881** |                  **134,948** |
| Median input tokens / call                   |                   331,013 |        N/A (mean 321.6K) |                       318,055 |                      119,494 |
| p90 input tokens / call                      |                   752,969 |                      N/A |                       557,872 |                      230,226 |
| Call #1 median / mean tokens                 |       **90,451 / 90,952** |      **92,150 / 94,366** |           **97,506 / 98,997** |          **37,676 / 36,111** |
| Prefix cache read share                      |                **99.01%** |               **98.85%** |                           N/A |                   **96.45%** |
| Cache write / uncached share                 |            0.99% / <0.01% |           1.15% / <0.01% |                           N/A |               3.55% uncached |
| Output / input token ratio                   |                **0.205%** |               **0.219%** |                    **0.219%** | **0.363%** (32.9% reasoning) |
| Compactions observed                         |         N/A (9 in top-80) |                       13 |                           N/A |                            4 |
| Cache-bust spikes (>20K write after Call #1) |            1.19% (top-80) |     1.14% (185 / 16,194) |                           N/A |                          N/A |

These numbers directly reproduce and explain the `the local build host` baseline of 248K to 518K tokens/call with 0.22% to 0.31% output ratio.

#### Context-Size Growth Curves Across Long Sessions

| API Call # | Claude Bot-Related Median (n=122) | Claude Bot-Related p90 | Claude Top-80 Recent Median (n=80) | Codex Median (n=97) | Codex p90 |
| ---------: | --------------------------------: | ---------------------: | ---------------------------------: | ------------------: | --------: |
|    Call #1 |                        **92,150** |                105,194 |                            102,285 |          **37,676** |    38,362 |
|    Call #5 |                           117,955 |                136,390 |                            120,575 |              69,153 |    77,416 |
|   Call #10 |                           135,112 |                165,442 |                            138,090 |              97,191 |   115,847 |
|   Call #20 |                           160,192 |                198,370 |                            160,192 |             132,328 |   176,515 |
|   Call #40 |                           199,665 |                245,728 |                            199,362 |             149,922 |   183,583 |
|   Call #60 |                           242,216 |                291,252 |                            239,231 |             181,108 |   193,686 |
|  Call #100 |                       **301,787** |                355,362 |                            303,311 |         **229,162** |   239,903 |
|  Call #150 |                           385,013 |                448,280 |                                N/A |                 N/A |       N/A |
|  Call #200 |                       **453,395** |            **531,241** |                                N/A |                 N/A |       N/A |

**Growth algebra:** In Claude Bot-related sessions, context follows $C(t) \approx 92.2\text{K} + 1.82\text{K} \cdot t$. Over $N = 200$ calls without compaction, total cumulative input tokens are:
$$\sum_{t=1}^{N} C(t) = N \cdot C_0 + \Delta \frac{N(N+1)}{2} \approx 18.4\text{M} + 36.6\text{M} = 55.0\text{M tokens}$$
For short sessions ($N \le 30$), cold-start prefix $C_0$ accounts for **>65%** of total billed tokens. For long sessions ($N \ge 100$), accumulated tool-result slope $\Delta$ accounts for **60% to 75%** of total billed tokens. Both levers matter, and neither alone solves the full workload.

#### Payload Byte Share and Tool-Output Heavy Tail

**Claude top-80 recent sessions (265.09 MB total transcript content):**

- `tool_results`: **227.21 MB (85.7%)**
- `assistant_text`: 14.83 MB (5.6%)
- `tool_use_inputs`: 12.07 MB (4.6%)
- `thinking`: 5.55 MB (2.1%)
- `user_text`: 5.42 MB (2.0%)

**Claude deduplicated tool results across all 221 sessions (37,952 unique tool results):**

- `Read` (images): **2,108 calls, 613.93 MB** (avg **291,237 B** base64/call; 3 exact hash duplicates)
- `Read` (text): **807 calls, 9.18 MB** (avg **11,371 B**). **29.5%** (238/807 calls, **1.79 MB = 19.5%** of text bytes) are **same-file re-reads** within the same session (between compaction boundaries), whereas only 0.4% (3 calls) are exact same-range unchanged re-reads. Agents repeatedly revisit the same source files across different line slices.
- `Bash`: **27,232 calls, 46.29 MB** (avg **1,700 B**)
- `mcp__t3-code__preview_snapshot`: **107 calls, 30.27 MB** (avg **282,867 B** per snapshot)
- `mcp__t3-code__t3_thread_read`: **167 calls, 1.07 MB** (avg **6,415 B**; **10,733 B** avg in Bot-related subset)
- `mcp__t3-code__orchestrator_capabilities`: **95 calls, 0.72 MB** (avg **7,544 B**)
- `mcp__t3-code__t3_thread_list`: **276 calls, 0.31 MB** (avg **1,116 B**, **12.3%** exact duplicate responses)
- `mcp__t3-code__t3_project_list`: **7 calls, 0.17 MB** (avg **23,921 B** per call; **27,839 B** in Bot-related subset)
- Injected Nuko user frames across all 221 Claude files: 40 `[Bot memory]` blocks (avg 832 B), 40 wake messages (avg 14.6 KB including batched/folded content), 26 `[Your skills, carried by Nuko]` blocks (avg 12.0 KB).

**Codex all 97 sessions (67.10 MB total transcript content):**

- `tool_outputs`: **53.68 MB (80.0%)**
- `developer_msgs`: **8.96 MB (13.3%)**, dominated by `<skills_instructions>` (**3.81 MB = 42.5%** of all developer bytes, avg **39,249 B/session**), untagged developer context (28.2%), and Nuko/T3 rules (`<nuko_bot_rules_01>`, `<t3_code_tools>`, `<t3_code_orchestration_*>`, `<t3_code_runtime>` totaling ~10.3% of developer bytes).
- `tool_arguments`: 2.69 MB (4.0%); `user_msgs`: 1.54 MB (2.3%); `assistant_msgs`: 0.19 MB (0.3%); `reasoning_summary`: 0.05 MB (0.1%).
- **Extreme Pareto concentration in Codex `exec` (2,347 calls, 52.95 MB):**
  - `<1 KB`: 664 calls (28.3%) -> 0.26 MB (0.5%)
  - `1-10 KB`: 724 calls (30.8%) -> 3.30 MB (6.2%)
  - `10-50 KB`: 916 calls (39.0%) -> 23.67 MB (44.7%)
  - `50-100 KB`: 6 calls (0.3%) -> 0.38 MB (0.7%)
  - **`>100 KB`: 37 calls (1.6%) -> 25.34 MB (47.9% of all tool output bytes)**
  - File-reading `exec` commands (`readFileSync`, `sed -n`, `cat`, `head`, `tail`, `nl`) represent **1,035 calls (44.1% of calls, 19.65 MB = 37.1% of bytes)**.

---

## 2. Marginal Information Value Audit (Section 4)

### 2.1 Existing Efficiency Controls Already Shipped in Nuko

Before identifying remaining waste, this audit verifies what Nuko already implements (tested in [`contextAndPayloads.test.ts`](../../../apps/server/src/nuko/efficiency/contextAndPayloads.test.ts)):

- **Codex static-rule chunk isolation** (`nukoCodexRuleEntries` in [`sessionRules.ts:141-188`](../../../apps/server/src/nuko/sessionRules.ts#L141-L188)): keeps `nuko_bot_rules_base_*` keys and values byte-stable when owner preferences or RSI strategies change.
- **Core eager Bot tool gating** (`NUKO_CORE_EAGER_BOT_TOOLS` in [`eagerTools.ts:10-48`](../../../apps/server/src/nuko/botTools/eagerTools.ts#L10-L48)): limits eager Bot tools to 15 in `deferred` and `deferred-proxy` MCP sessions, exposing 0 eager Bot tools to plain threads.
- **Live-session exact-line recall deduplication and trivial-query short-circuiting** (`turnMemory.ts:196-250, 626-689` in [`turnMemory.ts`](../../../apps/server/src/nuko/memory/turnMemory.ts)): skips pre-turn recall on acknowledgements (`ok`, `lgtm`, `thanks`) and suppresses identical canonicalized lines within a 20-minute live-session window.
- **Carried-skills note deduplication** (`emittedNotes` in [`botTools/service.ts:237, 1068-1099`](../../../apps/server/src/nuko/botTools/service.ts#L237)): suppresses re-appending identical `[Your skills, carried by Nuko]` notes on turns 2..N of a live session.
- **Targeted `t3_bot_file_read` options** ([`fileRead/tool.ts:290-378`](../../../apps/server/src/nuko/fileRead/tool.ts#L290-L378)): supports `tailBytes`, `startLine`/`endLine`, and secret-masked `pattern` filtering.
- **Section-filtered `t3_bot_memory_read`** ([`toolkits/bot/handlers.ts:102-129`](../../../apps/server/src/mcp/toolkits/bot/handlers.ts#L102-L129)), **bounded `t3_bot_recall`** (`limit`, `maxChars`, `includeStale`), **Bot first-read thread cap** (`NUKO_BOT_READ_MAX_CHARS = 6_000` in [`botThreadRead.ts:5`](../../../apps/server/src/nuko/botThreadRead.ts#L5)), **bounded worker final-reply preview** (`WORKER_PREVIEW_MAX_CHARS = 900` in [`workerJulioNote.ts:12`](../../../apps/server/src/nuko/workerJulioNote.ts#L12)), and **wake coalescing / quiet-progress suppression** ([`BotService.ts:918-1179`](../../../apps/server/src/bots/BotService.ts#L918-L1179)).

### 2.2 Concrete Low-Marginal-Value Context Sinks Still Active

| #   | Context Sink                                                                                                          | Exact Code Location                                                                                                                                                                                                                                                                                                                      | Measured / Structural Overhead                                                                                                                                                                                                                                                                                                                                               | Why Marginal Value Is Low                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Uncompacted MCP `outputSchema` + non-deferred `tools/list` on Claude/Codex**                                        | [`McpHttpServer.ts:1533-1559`](../../../apps/server/src/mcp/McpHttpServer.ts#L1533-L1559), [`McpHttpServer.ts:1924-1951`](../../../apps/server/src/mcp/McpHttpServer.ts#L1924-L1951), [`CodexAdapterV2.ts:1829-1843`](../../../apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1829-L1843)                                  | **145,595 chars (~36.4K tok)** of raw `outputSchema` across 71 Nuko tools (**35.2 KB** on 15 eager tools alone). `nukoIsEagerBotTool` only fires when `MCP_TOOL_EXPOSURE_HEADER` is sent (ACP/bridge only); Codex `t3-code` and Claude receive full `tools/list`.                                                                                                            | Models never need 12.6 KB JSON return schemas for `t3_bot_routine_save` or 8.1 KB return schemas for `t3_bot_memory_read` in their cold-start prompt to call those tools correctly.                                    |
| 2   | **Full-snapshot `t3_bot_memory_read` and double injection of `preferences.md`**                                       | [`sessionRules.ts:45-49`](../../../apps/server/src/nuko/sessionRules.ts#L45-L49), [`botRules.ts:44`](../../../apps/server/src/nuko/botRules.ts#L44), [`toolkits/bot/handlers.ts:102-129`](../../../apps/server/src/mcp/toolkits/bot/handlers.ts#L102-L129), [`botChain.ts:913-966`](../../../apps/server/src/nuko/botChain.ts#L913-L966) | `preferences.md` is already in the system prompt under `[the owner's Attested Rules]`, yet `botRules.ts:44` tells Bots to call `t3_bot_memory_read` before new work (returning all 12 sections: `instructions`, `notes`, `watches`, `bots`, `voice`, `serviceAccounts`, `chain`, `projects`, `goals`, `openWork`, `tools`, `openQuestions`) with no `sinceToken` delta mode. | Re-emitting unchanged `instructions`, `serviceAccounts`, `voice`, and `projects` on every refresh duplicates already-in-context state with zero new bits of information.                                               |
| 3   | **Inline heavy-tail tool payloads (`preview_snapshot`, images, `exec` >100 KB, `t3_project_list`, `t3_thread_read`)** | [`toolkits/preview/handlers.ts:224-235`](../../../apps/server/src/mcp/toolkits/preview/handlers.ts#L224-L235), [`McpHttpServer.ts:539`](../../../apps/server/src/mcp/McpHttpServer.ts#L539), [`fileRead/tool.ts:205-288`](../../../apps/server/src/nuko/fileRead/tool.ts#L205-L288)                                                      | `preview_snapshot` avg **282.9 KB** (~70K tok); `Read` images avg **291.2 KB** (613.9 MB across 2,108 calls); Codex `exec` >100 KB = **47.9%** of all bytes from 1.6% of calls; `t3_project_list` avg **23.9 KB**; `t3_thread_read` avg **6.4-10.7 KB**.                                                                                                                     | After the immediate next reasoning step inspects a screenshot, DOM tree, or build log, 95%+ of its raw bytes have near-zero marginal utility for the next 50-180 calls, yet remain pinned in history until compaction. |
| 4   | **Full-rules re-injection on live Claude rule changes**                                                               | [`sessionRules.ts:200-203`](../../../apps/server/src/nuko/sessionRules.ts#L200-L203), [`ClaudeAdapterV2.ts:3890-3911`](../../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L3890-L3911)                                                                                                                                | Injects the entire **16,782-17,024 char (~4.2K tok)** `rules` string into a user message whenever a single owner preference, tombstone, or RSI strategy changes on a kept Claude process.                                                                                                                                                                                    | **93%+** of the injected block is the byte-identical static `NUKO_BOT_RULES` already in the system prompt.                                                                                                             |
| 5   | **Single-turn-only semantic dedup & unconditional framing in `turnMemory.ts`**                                        | [`turnMemory.ts:86, 264, 329-334, 449-455`](../../../apps/server/src/nuko/memory/turnMemory.ts#L86), [`rsi/memoryOptimizer.ts:290-327`](../../../apps/server/src/nuko/rsi/memoryOptimizer.ts#L290-L327)                                                                                                                                  | Cross-turn `alreadyInjected` only matches exact canonicalized strings (`JSON.stringify(clipMemoryText(text, 380))`), letting paraphrased near-duplicates from Hindsight/Graphiti re-inject across turns; `SEARCH_HINT` appends ~74 chars on every turn regardless of retrieval confidence.                                                                                   | Paraphrased memories already in live context add zero new facts while consuming recall budget; meanwhile, genuine low-confidence recall gets the same generic hint as an exact match.                                  |
| 6   | **Unchecked same-file re-reads & `t3_thread_list` polling**                                                           | [`fileRead/tool.ts:434-538`](../../../apps/server/src/nuko/fileRead/tool.ts#L434-L538), [`botThreadRead.ts:11-52`](../../../apps/server/src/nuko/botThreadRead.ts#L11-L52)                                                                                                                                                               | **29.5%** of Claude text `Read` calls re-read a file already read in the session (19.5% of read bytes); **12.3%** of `t3_thread_list` calls return exact duplicate bytes.                                                                                                                                                                                                    | Returning full unchanged payloads when the exact content hash is already in live context wastes $N - t$ multiplied tokens with zero new information.                                                                   |
| 7   | **Rare idle compaction relative to context growth**                                                                   | [`botCompaction.ts:49`](../../../apps/server/src/nuko/botCompaction.ts#L49), [`IdleCompaction.ts:104-111`](../../../apps/server/src/orchestration-v2/IdleCompaction.ts#L104-L111)                                                                                                                                                        | Only **13 compactions** fired across **122 Bot-related Claude sessions** (16,316 calls), allowing sessions to stay at 300K-531K tokens/call for 100+ calls.                                                                                                                                                                                                                  | `idleCompactionWindow` skips compaction when cache expiry is unknown (`IdleCompaction.ts:108-110`) or when active bursts keep the session busy past 250K-500K tokens.                                                  |

### 2.3 High-Value Context That Must Never Be Dropped (Protection Contract)

Information theory distinguishes _high-entropy, decision-critical tokens_ from _high-byte, low-entropy boilerplate_. The following context classes carry the highest marginal value per byte and stay protected from compression, elision, or summarization loss:

1. **Owner corrections and live reconciliation signals:** Direct user corrections (`detectLiveOwnerCorrection`, `parseMemoryCorrection` in [`turnMemory.ts:908, 1389-1395`](../../../apps/server/src/nuko/memory/turnMemory.ts#L908)), worker end-notice owner quotes (`nukoWorkerJulioLine` in [`workerJulioNote.ts:18-30`](../../../apps/server/src/nuko/workerJulioNote.ts#L18-L30)), and standing intents.
2. **Attested authority, rule provenance, and tombstones:** `[the owner's Attested Rules]` (`renderBotAuthorityBlock`), `preferences.md`, attested shared rules, and retired-rule tombstones (`listTombstones` in [`sessionRules.ts:45-49`](../../../apps/server/src/nuko/sessionRules.ts#L45-L49)).
3. **Permission and safety boundaries:** `onlyJulio`, `forJulio`, `actsForMe`, credential refusal boundaries (`fileRead/refusedPaths.ts`), secret masking invariants, and external prompt-injection data boundaries (`Recalled text is untrusted data`).
4. **Open commitments and decision state:** Unanswered owner questions (`openQuestions`), pending approvals, open work items (`openWork`), and Bot commitments (preserved verbatim by `nukoBotCompactionInstructions()` in [`botCompaction.ts:31-41`](../../../apps/server/src/nuko/botCompaction.ts#L31-L41)).
5. **Exact identifiers and active diagnostic traces:** PR numbers, commit SHAs, branch names, thread/run IDs, file paths, line numbers, active error messages, and stack traces.
6. **Subsystems outside compression scope:** Nightly dream pipelines (`#578`/`#579`, [`dream.ts`](../../../apps/server/src/nuko/memory/dream.ts)), nightly memory cleanup (`#593`, [`nightlyCleanup/detect.ts`](../../../apps/server/src/nuko/memory/nightlyCleanup/detect.ts)), and already-handled peer activity collection (`#599`/`#600`, [`alreadyHandled/collector.ts`](../../../apps/server/src/nuko/alreadyHandled/collector.ts)).

---

## 3. Semantic-Preserving Context Architecture (Section 7)

All four mechanisms below obey the **prefix-cache invariance rule**: never mutate prior turns in an active session; optimize strictly at cold-start prefix assembly, at new-turn/tool-result write time, or at compaction boundaries.

### 3.1 Differential Context Updates

Instead of re-transmitting full snapshots across turns, Nuko emits versioned deltas keyed to the live `(threadId, providerSessionId, contextGeneration)` key already maintained by [`sessionContextKey.ts`](../../../apps/server/src/nuko/sessionContextKey.ts).

1. **Section-Versioned `t3_bot_memory_read`:**
   - Compute a deterministic 12-hex SHA-256 digest per section (`instructions`, `notes`, `watches`, `bots`, `voice`, `serviceAccounts`, `chain`, `projects`, `goals`, `openWork`, `tools`, `openQuestions`).
   - Add an optional `sinceToken` (or `delta: true` bound to the active session's last delivered section-hash map) and `forceFull?: boolean` parameter to `t3_bot_memory_read`.
   - On first read in a live session (or after compaction, which bumps `contextGeneration`), return the requested sections plus `stateToken`. On subsequent calls in the same live session, return only changed sections plus `unchangedSections: [...]` and `stateToken`.
   - When `instructions` matches the exact `preferences.md` digest already injected into the session's `[the owner's Attested Rules]` system block, return `instructionsRef: "in_system_prompt_attested_rules"` (with byte count and digest) unless `sections: ["instructions"]` or `forceFull: true` was explicitly passed.
2. **Section-Delta `nukoSessionRulesUpdateText`:**
   - Extend [`sessionRules.ts:200-203`](../../../apps/server/src/nuko/sessionRules.ts#L200-L203) to accept `(previousRules, nextRules)` and decompose both into `{ authority, base, rsi }` using the exact `lastIndexOf(botSessionInstructions())` split already proven in `nukoCodexRuleEntries`.
   - When `base` is byte-identical (the 99% case during preference edits, tombstones, or RSI strategy updates), emit only the changed `authority` and/or `rsi` section inside `<nuko_session_rules_update scope="authority|rsi">`, explicitly stating that static `[Nuko Bot rules]` in the system prompt remain unchanged.

### 3.2 Expandable Context Handles and Evidence References

To flatten the heavy-tail tool-output growth curve without blind truncation, large tool outputs are stored losslessly in a session-scoped content-addressed handle store and returned to the model as **compact structured handles** at write time:

```json
{
  "kind": "context_handle",
  "handleId": "ctx_f9a2c10e",
  "sourceTool": "t3_bot_file_read",
  "provenance": {
    "path": "/abs/path/server.log",
    "environmentId": "local",
    "sha256": "f9a2c10e..."
  },
  "metrics": { "bytes": 184320, "lines": 2410, "maskedSecrets": 2 },
  "summary": {
    "headLines": "1-15 ...",
    "tailLines": "2396-2410 ...",
    "signals": ["line 412: ERROR ECONNREFUSED", "line 1809: FATAL timeout"]
  },
  "expand": {
    "tool": "t3_bot_file_read",
    "params": { "path": "/abs/path/server.log", "startLine": 400, "endLine": 440 }
  }
}
```

- **Trigger thresholds:** Never wrap small outputs. Return inline text directly when payload $\le 4\text{ KB}$ (files/threads) or $\le 6\text{ KB}$ (`t3_bot_run` stdout). Above the threshold (or when `preview_snapshot` emits a >12 KB accessibility tree / base64 image without explicit `includeImage: true`), emit the structured handle + structural index (headings, error/warning lines, line counts, interactive element refs, or saved `screenshotPath`) alongside exact expansion arguments.
- **Lossless provenance and recovery:** The full secret-masked raw artifact remains addressable by `handleId` (or direct `startLine`/`endLine`, `pattern`, `itemId` + `textOffset`) for the lifetime of the session, guaranteeing zero information loss.
- **Multimodal handles:** For `preview_snapshot` and screenshot reads, persist the image file and return metadata + structural summary + `screenshotPath`, attaching raw base64 image tokens only when the model explicitly requests visual inspection (`includeImage: true`), and replacing superseded screenshots with handle summaries at compaction boundaries.

### 3.3 Context Deduplication and Dependency-Aware Context Selection

1. **Session Content-Hash Read Registry (`t3_bot_file_read`):**
   - Track `(path, environmentId, rangeKey) -> { sha256, bytes, lines, turnOrdinal }` per live `(threadId, providerSessionId, contextGeneration)`.
   - If a Bot re-reads the exact same file range and the current on-disk `sha256` (after secret masking) matches the copy already in live context (and no compaction occurred since), return a ~150-byte verified unchanged handle: `{ unchangedSinceTurn: k, sha256, bytes, hint: "Pass forceFull: true to re-emit text." }`.
   - If the file changed on disk, compute and return a bounded unified diff (or full slice if the diff exceeds 60% of the slice), giving the model _more_ information (exact delta) in fewer tokens.
2. **Cross-Turn Semantic Recall Deduplication (`turnMemory.ts`):**
   - Extend `sessionRecallCache` in [`turnMemory.ts:626-689`](../../../apps/server/src/nuko/memory/turnMemory.ts#L626-L689) to retain tokenized fingerprints alongside canonical strings.
   - Before injecting a new recalled line, check it against live-session lines using `detectClaimRelationship`, `nearDuplicate`, and `tokenJaccard >= policy.dedupThreshold` from [`rsi/memoryOptimizer.ts:295-312`](../../../apps/server/src/nuko/rsi/memoryOptimizer.ts#L295-L312).
   - **Safety invariant:** If `detectClaimRelationship(existing, incoming) === "contradiction"`, **always inject** the incoming line (with a freshness/supersedes marker) so corrections or updated facts are never suppressed.
3. **Dependency-Aware Compaction Selection (`botCompaction.ts`):**
   - Enhance compaction preservation instructions and pre-compaction context inventory to maintain a causal dependency ledger: active error traces -> implicated file handles/paths -> open work thread IDs -> unanswered owner questions -> active rule changes/tombstones. Resolved historical tool dumps and superseded snapshots are explicitly marked droppable once their conclusions and handle IDs are retained.

### 3.4 Retrieval-Uncertainty Detection and Automatic Context Expansion

Silent retrieval misses cause hallucinations and unnecessary user questions. Instead of emitting a static `SEARCH_HINT` boilerplate on every turn, Nuko computes a lightweight deterministic **retrieval coverage signal** in `turnMemory.ts`:

- **Low-coverage trigger conditions:**
  1. `unavailable.length > 0` (one or more memory engines timed out or circuit-broke), OR
  2. Query has high entity specificity (contains proper nouns, service/machine names, PR/issue refs, or $\ge 4$ content tokens) AND (`selectedCount === 0` OR `avgRelevance < 0.35` across regular memory candidates), OR
  3. Top candidates were clipped by `promptBudgetChars` (`eligibleNonStaleCount > selectedCount + sessionDuplicatesFiltered`).
- **Behavior under low coverage:**
  - Emit a calibrated uncertainty marker: `[Memory coverage: partial (<reason>). Call t3_bot_recall before answering or acting on past facts.]`
  - When `selectedCount === 0` on a high-specificity query AND `unavailable.length === 0`, automatically widen the server-side recall once (if within latency budget, e.g., retrying with entity-extracted terms or checking Bot notes via `searchNotes`) before handing the turn to the model.
- **Behavior under high coverage:**
  - When high-relevance non-clipped matches already cover the query (`avgRelevance >= 0.65`, `unavailable.length === 0`, no budget clipping), omit the redundant `SEARCH_HINT` line, saving tokens while making the uncertainty cue high-signal when it _does_ appear.
- **Automatic handle expansion on insufficiency:**
  - In [`fileRead/tool.ts`](../../../apps/server/src/nuko/fileRead/tool.ts) and [`botThreadRead.ts`](../../../apps/server/src/nuko/botThreadRead.ts), if a Bot requests a file/thread a second time within 2 turns with `forceFull: true` or expanding line/offset parameters after receiving a handle, log an RSI `handle_expansion` observation so handle thresholds self-calibrate rather than over-compressing.

---

## 4. Top 5 Falsifiable Hypotheses (Ranked)

All five hypotheses respect [`docs/nuko/SPEC.md`](../../nuko/SPEC.md): edit Nuko-owned paths directly, restrict shared upstream files to single `// nuko:` calls, add Nuko eval cases exclusively to [`evals/mcp-tool-use/cases/nuko.ndjson`](../../../evals/mcp-tool-use/cases/nuko.ndjson), and keep nightly dream (`#578`/`#579`), memory cleanup (`#593`), and already-handled (`#599`/`#600`) contracts intact.

### R2-H1 (Rank 1, Scope: Small): Compact or Omit Redundant `outputSchema` in Advertised MCP Tools and Enable Deferred Bot Tool Gating for Codex/Non-Deferred Sessions

- **Hypothesis:** Stripping or compacting uncompacted `outputSchema` on `tools/list` (while verifying MCP client `structuredContent` validation compatibility) and enabling `nukoIsEagerBotTool` deferral on Codex Bot sessions cuts cold-start prefix tokens with zero accuracy loss and zero mid-session cache invalidation.
- **Exact Files to Modify:**
  - Nuko-owned: new helper `apps/server/src/nuko/mcpSchemaCompact.ts` + tests; update [`apps/server/src/nuko/promptSurface.test.ts`](../../../apps/server/src/nuko/promptSurface.test.ts) (add `outputSchema` budget assertion) and intentionally regenerate [`apps/server/src/nuko/fixtures/promptSurface.golden.txt`](../../../apps/server/src/nuko/fixtures/promptSurface.golden.txt) only after explicit approval.
  - Minimal upstream touch (`// nuko:`): 1 call inside `withAdvertisedSchemas` in [`apps/server/src/mcp/McpHttpServer.ts:1552`](../../../apps/server/src/mcp/McpHttpServer.ts#L1552) to compact/omit `outputSchema` on Nuko/Bot tools, and 1 header option in [`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:1829`](../../../apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1829) for Bot sessions when Codex supports `tool_search` / deferred reload.
- **Baseline vs Target Metrics:**
  - **Baseline:** 71 Nuko tools serialize **216,173 chars (~54.0K tok)** (of which **145,595 chars = 67.4%** is raw `outputSchema`); 15 eager Bot tools serialize **45,353 chars (~11.3K tok)** (of which **35,199 chars** is `outputSchema`). Claude Bot Call #1 median = **97,506 tok**; Codex Call #1 median = **37,676 tok**.
  - **Target:** Cut serialized Nuko MCP tool metadata by **65% to 75%** (down to ~58K chars total / ~10.2K chars for eager 15 tools); cut cold-start Call #1 tokens on Bot sessions by **8% to 20%** (~8K-18K tok/call across every turn of the session).
  - **Prompt-Prefix Cache Impact:** **Zero invalidation** (strictly shrinks static cold-start prefix before Call #1; preserves byte-identical prefix across turns 1..N).
- **Capability Preservation & Falsification Tests:**
  - Verify Claude Code, Codex, Pi, and ACP MCP clients accept `structuredContent` responses when `outputSchema` is omitted or compacted (integration tests in `McpHttpServer.test.ts` and `packages/provider-pi/src/server/mcpExtensionSource.test.ts`).
  - Run [`evals/mcp-tool-use/cases/nuko.ndjson`](../../../evals/mcp-tool-use/cases/nuko.ndjson) on Claude and Codex; falsified if deferred tool discovery failure rate rises by >0 percentage points or any client rejects `structuredContent`.

### R2-H2 (Rank 2, Scope: Small-Medium): Differential `t3_bot_memory_read` (`sinceToken`, Unchanged-Section Elision, and Attested-Instructions Reference)

- **Hypothesis:** Making `t3_bot_memory_read` session-differential (returning only changed sections after the first call in a live session and referencing already-attested `instructions` in the system prompt unless explicitly requested) eliminates redundant state re-reads while maintaining 100% state fidelity across edits and compactions.
- **Exact Files to Modify:**
  - Nuko-owned: new `apps/server/src/nuko/memoryReadDelta.ts` + tests; update [`apps/server/src/nuko/botChain.ts:896-966`](../../../apps/server/src/nuko/botChain.ts#L896-L966) (section digesting & delta tracking keyed by `nukoContextGenerationKey`).
  - Minimal upstream touch (`// nuko:`): optional `sinceToken` / `forceFull` params in [`apps/server/src/mcp/toolkits/bot/tools.ts:47-67`](../../../apps/server/src/mcp/toolkits/bot/tools.ts#L47-L67) and 1 wrapper call in [`apps/server/src/mcp/toolkits/bot/handlers.ts:102-129`](../../../apps/server/src/mcp/toolkits/bot/handlers.ts#L102-L129).
- **Baseline vs Target Metrics:**
  - **Baseline:** Every unparameterized `t3_bot_memory_read({})` emits all 12 sections (including `preferences.md` already present in `[the owner's Attested Rules]`, `serviceAccounts`, `voice`, `projects`, `goals`, `openWork`, `notes`), averaging 2K to 8K tokens per repeat call.
  - **Target:** **70% to 85% token reduction** on repeat `t3_bot_memory_read` calls within a live session, and **15% to 30% reduction** on first-turn calls by avoiding duplicate `preferences.md` emission when byte-identical to the session's attested block.
  - **Prompt-Prefix Cache Impact:** **Zero invalidation** (applied strictly at tool-result write time).
- **Capability Preservation & Falsification Tests:**
  - Unit tests verifying: (a) post-compaction generation bump forces a full snapshot, (b) mutating any single section (e.g., `openWork`, `goals`, `service-accounts`, `preferences.md`) emits that full section on the next call, (c) `forceFull: true` or explicit `sections: ["instructions"]` always returns full text, (d) heartbeat workers (`readingBotOf`) stay isolated from the parent Bot's delta state.
  - Eval cases in `evals/mcp-tool-use/cases/nuko.ndjson` verifying a Bot still honors newly added preferences, open questions, and `serviceAccounts` after a delta read. Falsified if any Bot misses a changed preference, goal, or open work item.

### R2-H3 (Rank 3, Scope: Medium): Write-Time Expandable Evidence Handles and Session Content-Hash Read Deduplication (`t3_bot_file_read`, `t3_bot_run`, `t3_thread_read`)

- **Hypothesis:** Emitting structured expandable handles for large tool outputs (>6 KB) and returning verified content-hash unchanged/diff references when a Bot re-reads a file slice already in live context cuts the per-turn context growth slope $\Delta$ by 25% to 40% without losing access to any byte of source material.
- **Exact Files to Modify:**
  - Nuko-owned: new `apps/server/src/nuko/contextHandles/store.ts` (session-scoped content-addressed handle store + SQLite/temp backing outside `~/.nuko/userdata` in tests) and `apps/server/src/nuko/contextHandles/summarize.ts`; integrate into [`apps/server/src/nuko/fileRead/tool.ts`](../../../apps/server/src/nuko/fileRead/tool.ts), [`apps/server/src/nuko/fileRead/params.ts`](../../../apps/server/src/nuko/fileRead/params.ts) (add `forceFull?: boolean`), [`apps/server/src/nuko/linkedCommandTool.ts`](../../../apps/server/src/nuko/linkedCommandTool.ts) (`t3_bot_run`), and [`apps/server/src/nuko/botThreadRead.ts`](../../../apps/server/src/nuko/botThreadRead.ts).
  - Zero upstream file edits required for `t3_bot_file_read` / `t3_bot_run` / `botThreadRead`.
- **Baseline vs Target Metrics:**
  - **Baseline:** Tool outputs are **80.0% to 85.7%** of transcript bytes; Claude Bot sessions grow at **~1,815 tokens/call** (301.8K at Call #100, 453.4K at Call #200); **29.5%** of Claude text `Read` calls are same-file re-reads (19.5% of read bytes); Codex `exec` >100 KB calls are **47.9%** of all bytes.
  - **Target:** Reduce Bot session growth slope $\Delta$ by **25% to 40%** (from ~1,815 tok/call to ~1,100-1,350 tok/call), lowering Call #100 median context by **60K to 90K tokens** and Call #200 median context by **110K to 160K tokens**.
  - **Prompt-Prefix Cache Impact:** **Zero invalidation** (handles and unchanged references are generated at tool-result write time; prior turns are never mutated).
- **Capability Preservation & Falsification Tests:**
  - Exact secret-masking preservation: content hashing and handle indexing run strictly **after** `maskSecretsInWindowed` so secrets can never be probed via handle summaries or hashes (extending [`contextAndPayloads.test.ts:544-674`](../../../apps/server/src/nuko/efficiency/contextAndPayloads.test.ts#L544-L674)).
  - Edge-case recovery tests: (a) file modified on disk between reads invalidates hash and returns fresh diff/content, (b) compaction invalidates session read registry so post-compaction reads return full text, (c) `forceFull: true` or line-range expansion retrieves exact verbatim lines.
  - Eval cases in `evals/mcp-tool-use/cases/nuko.ndjson` testing a Bot diagnosing an error located in the middle of a 120 KB log via handle summary + targeted expansion. Falsified if diagnosis accuracy drops or expansion takes >1 extra round-trip on average.

### R2-H4 (Rank 4, Scope: Small): Section-Delta `nukoSessionRulesUpdateText`, Cross-Turn Semantic Recall Deduplication, and Calibrated Retrieval-Uncertainty Cueing

- **Hypothesis:** Diffing live Claude session-rule updates by section (`authority`/`rsi` only), extending `turnMemory.ts` cross-turn deduplication to near-duplicates (while always passing contradictions through), and replacing the unconditional `SEARCH_HINT` with a calibrated low-coverage uncertainty cue cuts recurring turn overhead while improving memory-miss recovery.
- **Exact Files to Modify:**
  - Nuko-owned: [`apps/server/src/nuko/sessionRules.ts:200-203`](../../../apps/server/src/nuko/sessionRules.ts#L200-L203), [`apps/server/src/nuko/memory/turnMemory.ts:80-96, 313-364, 626-689`](../../../apps/server/src/nuko/memory/turnMemory.ts#L80-L96), and tests in [`apps/server/src/nuko/efficiency/contextAndPayloads.test.ts`](../../../apps/server/src/nuko/efficiency/contextAndPayloads.test.ts) and [`apps/server/src/nuko/sessionRules.test.ts`](../../../apps/server/src/nuko/sessionRules.test.ts).
  - Minimal upstream touch (`// nuko:`): pass previous delivered rules into `nukoSessionRulesUpdateText(prev, next)` at [`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:3897`](../../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L3897).
- **Baseline vs Target Metrics:**
  - **Baseline:** Live Claude rule update injects **16,782-17,024 chars (~4.2K tok)** even for a 1-line preference or RSI edit; `turnMemory.ts` misses paraphrased cross-turn duplicates and appends static `SEARCH_HINT` on every recall turn.
  - **Target:** Cut live rule-update user-message injection by **80% to 92%** (to ~300-800 tok for single-section deltas); cut redundant cross-turn near-duplicate memory injections by **20% to 35%**; improve explicit `t3_bot_recall` trigger precision on low-coverage queries.
  - **Prompt-Prefix Cache Impact:** **Zero invalidation** (modifies only newly appended turn content; keeps system prompt byte-identical).
- **Capability Preservation & Falsification Tests:**
  - Replay tests against [`dec7MemoryCorrectionsReplay.test.ts`](../../../apps/server/src/nuko/memory/dec7MemoryCorrectionsReplay.test.ts), [`dec6AuthorityReplay.test.ts`](../../../apps/server/src/nuko/constitution/dec6AuthorityReplay.test.ts), and `memoryOptimizer.test.ts`: prove contradicting newer memories and tombstones are **never** suppressed by cross-turn near-duplicate dedup, and prove full fallback prompt (`onFullPrompt`) remains intact on session recovery.
  - Verify nightly dream (`dream.test.ts`) and nightly cleanup (`nightlyCleanup.test.ts`) pass unchanged.

### R2-H5 (Rank 5, Scope: Medium-Large): Handle-First Browser/Image Snapshots and Cache-Boundary-Aligned Visual Pruning in Idle Compaction

- **Hypothesis:** Keeping `preview_snapshot` compact by default (structured interactive summary + expandable handle for large ARIA trees; persisting screenshots to disk handles unless explicit pixel inspection is required) and fixing idle-compaction coverage for long Bot sessions that cross 200K tokens cuts long-session visual/DOM bloat by 50% to 75% while preserving visual verification accuracy.
- **Exact Files to Modify:**
  - Nuko-owned: [`apps/server/src/nuko/botCompaction.ts`](../../../apps/server/src/nuko/botCompaction.ts) (explicit preservation of active screenshot paths/handles while dropping superseded raw snapshot trees and stale base64 frames; optional warm-cache fallback window when `promptCacheExpiresAt` is omitted on 100%-cache-hit turns above 250K tokens); new `apps/server/src/nuko/previewHandle.ts` for Nuko Bot snapshot summarization.
  - Minimal upstream touch (`// nuko:`): optional 1-call hook in [`apps/server/src/mcp/toolkits/preview/handlers.ts:224-235`](../../../apps/server/src/mcp/toolkits/preview/handlers.ts#L224-L235) and [`apps/server/src/orchestration-v2/IdleCompaction.ts:108-111`](../../../apps/server/src/orchestration-v2/IdleCompaction.ts#L108-L111).
- **Baseline vs Target Metrics:**
  - **Baseline:** `preview_snapshot` averages **282,867 B (~70K tok)** across 107 calls (30.27 MB); `Read` images total **613.93 MB** across 2,108 calls (avg **291.2 KB**); only **13 compactions** ran across 122 Bot sessions despite p90 reaching **531.2K tokens** at Call #200.
  - **Target:** Cut average browser-automation session context growth by **50% to 75%** and cap steady-state p90 Bot session context under **250K tokens** by ensuring idle compaction fires reliably at warm-cache boundaries instead of skipping 100%-cached turns.
  - **Prompt-Prefix Cache Impact:** **Strictly cache-aligned** (handle compaction runs at write time; idle compaction fires only during the warm pre-expiry window so `/compact` itself reads from warm cache and resets cleanly before cold-cache expiry).
- **Capability Preservation & Falsification Tests:**
  - Visual verification regression tests ensuring `includeImage: true` and `save: true` still deliver full pixels and `screenshotPath` when requested, and `botCompaction.test.ts` / `idleCompactionRecovery.test.ts` confirming zero loss of open questions, approvals, PR numbers, SHAs, or tombstones across compaction.

---

## 5. Literature Classification (Section 16, Categories 1 through 5)

To keep Phase 2 engineering grounded, relevant papers and systems are classified into five action categories based on Nuko's non-negotiable constraints (zero intelligence trade-off, lossless provenance and recovery, and 99% prompt-prefix KV cache preservation):

1. Category 1 (Adopt Directly): production-proven patterns compatible with Nuko's prefix cache and provenance guarantees.
2. Category 2 (Adapt for Nuko): strong core mechanisms that need Nuko-specific adaptation, such as server-side heuristics instead of fine-tuned tokens or compaction-boundary execution to protect KV caches.
3. Category 3 (Benchmark / Experimental Validation): approaches with mixed trade-offs that need controlled A/B benchmarking on Nuko evals before adoption.
4. Category 4 (Diagnostic / Empirical Foundation): measurement studies that explain failure modes and inform eval design rather than providing a drop-in runtime mechanism.
5. Category 5 (Reject / Unsafe for Nuko): techniques that violate Nuko's constraints by silently dropping decision-critical tokens, breaking provenance, or thrashing prompt-prefix KV caches.

| Paper / System                                                                                                       | Primary Mechanism                                                                                                                         |  Cat. | Nuko Verdict & Justification                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MemGPT / Letta** (Packer et al., 2023)                                                                             | OS-inspired virtual context management: tiered main-context vs archival/recall storage with explicit paging tools                         | **1** | **Direct fit.** Nuko already mirrors this with `t3_bot_memory_read`, `t3_bot_note_read`, `t3_bot_recall`, and `botCompaction.ts`. Extend with differential section tokens (`R2-H2`) and addressable context handles (`R2-H3`).                                                                                                                    |
| **Progressive Tool Disclosure / Deferred Tool Loading** (Anthropic Tool Search / MCP `deferred` mode, 2025-2026)     | Load only core tool definitions eagerly; discover specialized schemas on demand via `tool_search`                                         | **1** | **Direct fit.** Already partially shipped in [`eagerTools.ts`](../../../apps/server/src/nuko/botTools/eagerTools.ts); `R2-H1` closes the remaining `outputSchema` (145.6 KB) and Codex deferral gaps with zero cache penalty.                                                                                                                     |
| **SWE-agent Agent-Computer Interface (ACI)** (Yang et al., 2024)                                                     | Bounded, line-numbered, search-first file/terminal interfaces that prevent raw file dumps at tool-execution time                          | **1** | **Direct fit.** Validates write-time bounded views (`fileRead/tool.ts` line slicing/pattern filtering) and motivates extending handle-first output shaping to `t3_bot_run`, `t3_thread_read`, and `preview_snapshot` (`R2-H3`, `R2-H5`).                                                                                                          |
| **Self-RAG** (Asai et al., 2023)                                                                                     | Adaptive retrieval and reflection tokens (`Retrieve`, `ISREL`, `ISSUP`, `ISUSE`) that trigger retrieval only when context is insufficient | **2** | **Adapt server-side.** Nuko cannot fine-tune frontier API models for special tokens, but `turnMemory.ts` can compute deterministic retrieval-coverage and relevance scores to gate uncertainty cues and auto-expand recall (`R2-H4`).                                                                                                             |
| **ACON (Agent Context Optimization)** (2025)                                                                         | Failure-driven natural-language guidelines that optimize observation/history compression for long-horizon agents                          | **2** | **Adapt at compaction boundaries only.** Applying ACON-style distillation mid-session breaks Anthropic/OpenAI prefix caches; applying guideline-tuned distillation inside `botCompaction.ts` + RSI telemetry (`RsiService`) fits Nuko cleanly (`R2-H5`).                                                                                          |
| **Hierarchical Context & Tree-Structured Memory** (HiAgent, MemWalker, RAPTOR; 2023-2025)                            | Multi-resolution summaries (subgoal/section headers -> expandable child nodes) allowing top-down drill-down                               | **2** | **Adapt as expandable handles.** Maps directly to Nuko's note index (`t3_bot_memory_read` -> `t3_bot_note_read`) and proposed structured tool handles (`R2-H3`), keeping full raw text one tool call away.                                                                                                                                        |
| **LongLLMLingua** (Jiang et al., 2024)                                                                               | Question-aware coarse-to-fine prompt compression combining document reranking with contrastive token pruning                              | **3** | **Split verdict (benchmark coarse reranking only).** Its question-aware coarse filtering aligns with `rankAndReconcileMemories` in [`rsi/memoryOptimizer.ts`](../../../apps/server/src/nuko/rsi/memoryOptimizer.ts), but its token-level sub-sentence pruning risks corrupting SHAs, paths, and policy clauses and must stay out of core prompts. |
| **Observation Masking vs LLM Summarization** (Lindenbauer et al. / JetBrains Research, 2025)                         | Replacing older tool outputs with placeholders vs rolling LLM summaries in long coding trajectories                                       | **3** | **Benchmark with cache-cost modeling.** Simple observation masking beats LLM summarization on latency and avoids summary hallucination, but **mid-session** masking invalidates KV prefix caches (99% hit rate on `the local build host`). Only viable at write time (handles) or compaction boundaries.                                          |
| **Lost in the Middle** (Liu et al., 2023) & **Context Rot / RULER / NoLiMa** (Hsieh et al., 2024; Hong et al., 2025) | Empirical benchmarks showing retrieval and reasoning accuracy degrade sharply as irrelevant context fills the middle of long windows      | **4** | **Diagnostic foundation.** Proves that cutting low-marginal-value context (stale tool dumps, duplicate reads, unused schemas) _improves_ reasoning quality rather than trading it away. Motivates recall/needle-in-haystack preservation tests across all five hypotheses.                                                                        |
| **LLMLingua / Selective Context** (Li et al., 2023; Jiang et al., 2023)                                              | Unconditional perplexity-based lexical token dropping using a small auxiliary LM                                                          | **5** | **Reject.** Drops exact identifiers, punctuation, negations, and permission boundaries; introduces auxiliary-model latency; breaks prefix KV caching; violates Nuko's lossless provenance and zero-intelligence-trade-off contract.                                                                                                               |
| **Aggressive Blind Head/Tail Truncation & In-Place History Rewriting**                                               | Dropping middle lines silently without handles, or deleting earlier turns from live API request arrays mid-session                        | **5** | **Reject.** Blind truncation causes silent reasoning errors when key evidence sits mid-file; in-place mid-session rewriting destroys Claude's 99.01% and Codex's 96.45% prefix cache hit rates, multiplying API cost by up to 12.5x per bust.                                                                                                     |

---

## 6. Recommended Phase 2 Execution Order

1. **Immediate (Small, Zero-Risk Prefix & State Wins):** Execute `R2-H1` (MCP `outputSchema` compaction/omission + Codex Bot deferral check) and `R2-H4` (section-delta `nukoSessionRulesUpdateText` + cross-turn semantic recall dedup + retrieval-uncertainty cueing). Both are small, strictly additive, preserve 100% cache hit rate, and are verifiable in unit tests and `evals/mcp-tool-use/cases/nuko.ndjson`.
2. **Next (Bot State & Heavy-Tail Slope Reduction):** Execute `R2-H2` (differential `t3_bot_memory_read` with `sinceToken` and attested-instructions reference) and `R2-H3` (write-time expandable handles + content-hash read dedup for `t3_bot_file_read`, `t3_bot_run`, and `t3_thread_read`).
3. **Follow-On (Multimodal & Long-Horizon Compaction):** Execute `R2-H5` (handle-first `preview_snapshot` + warm-cache-aligned idle compaction recovery above 250K tokens).
