# Memory and dreaming eval, December 2026

Measured on hermes-home on 2026-12-03 against the live Hindsight, Honcho and Graphiti services, with read-only queries and no settings changed. The eval is `vp run nuko:memory-eval`; [How to run it](#how-to-run-it) explains each suite and score.

## Short answer

- **Speed.** Before a Bot turn starts, Nuko waits for memory: on real traffic, 2.7 s at the median and 3.0 s at p95, which is Hindsight's deadline. 40 to 43% of real turns lost a Hindsight bank to that deadline. In the live log, Hindsight cancelled 209 of 764 recalls (27%) between Dec 2 and 3. The cost is Hindsight's cross-encoder reranker, which scores 60 candidates per bank and gets slower with every token of the query. Graphiti (0.5 s) and Honcho (0.1 s) are fine.
- **Accuracy.** For a plain question, the answer is in the first three recalled lines 78% of the time, and no changed or forgotten fact leaked in any case. Recall failed on the messages that are not plain questions: a quoted message, a watch update or a routine update searched with its link, boilerplate and ids, missed the deadline and found nothing.
- **Reliability.** Every message Julio sends while a Bot is already working (61 of 297 since Nov 29) never reached Honcho or Graphiti. Tests and dev servers started inside Nuko wrote test messages into Julio's live memory, and Honcho drew conclusions about him from them. A restart drops what waits in the outbox; in practice that cost at most 1 message in 4 days.
- **Dreaming.** Both engines already consolidate on their own (issue #193, check 2). Hindsight used about 480,000 tokens in 24 hours to extract and consolidate, and holds 709 observations drawn from 299 facts in Nico's bank, 74 pairs of them near repeats. Honcho dreamed 4 times since Nov 30; one run failed on a 503 from the model proxy. The replay test (check 1) now exists: one dream over Nico's last 14 days costs about 122,000 input tokens and returned 10 proposals per run, all citing a real message.
- **Fixed in this round,** each with its own pull request: the recall query now leaves out links, ids and wake boilerplate, and the secret check reads the words a quote carries (real turns that lost a bank: 40% to 3% under the morning's load, 9% to 1% on a quieter host; answer in the top three lines: 78% to 83%; recall: 84% to 92%), steered messages are learned, and server tests no longer reach the engines an agent's environment names. See [Changes made](#changes-made).
- **Biggest remaining win, a setting:** rerank 20 Hindsight candidates instead of 60. Every answer in the eval sat within the top 13 before reranking, and 20 candidates score about 3 times faster.

## How to run it

`vp run nuko:memory-eval` runs the `live`, `reliability` and `dreaming` suites against the engines named in `~/.nuko/service.env` (or the `NUKO_*` variables already set). The `traffic`, `coverage` and `replay` suites also read Nuko's database: copy it with `sqlite3 "file:$HOME/.nuko/userdata/statev2.sqlite?mode=ro" ".backup /tmp/statev2.sqlite"` and pass `--suite traffic,coverage --state-db /tmp/statev2.sqlite`. Reports land in `evals/runs/memory/`.

| Suite         | What it measures                                          | How                                                                                                                                                                                                                                                                                                                                           |
| ------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live`        | Accuracy and speed of pre-turn recall and `t3_bot_recall` | 21 questions with known answers ([`cases.ts`](../../../apps/server/scripts/nuko-memory-eval/cases.ts)) through the same `makeTurnMemory` and `BotMemory` code a turn runs: 3 passes (the first is "cold"), then one pass with no deadline to show each engine's real latency. The learning write is built and dropped, so nothing is written. |
| `traffic`     | Speed on real traffic                                     | The last 80 messages that started a Bot turn, replayed through pre-turn recall.                                                                                                                                                                                                                                                               |
| `reliability` | What a slow, failing or restarted engine does to a turn   | Local stand-in engines. The restart case kills a writer process while its outbox holds writes, then starts a new one.                                                                                                                                                                                                                         |
| `coverage`    | Which of Julio's messages reached Honcho and Graphiti     | His messages in the database copy against Honcho's messages and Graphiti's episodes.                                                                                                                                                                                                                                                          |
| `dreaming`    | What the engines' own consolidation produced and cost     | Hindsight's observations against their source facts and its model calls, Honcho's dream runs, Graphiti's ended facts.                                                                                                                                                                                                                         |
| `replay`      | The replay test from #193                                 | One dream over a Bot's recent chat that writes nothing. Each proposal comes with automatic checks and the closest saved line, for Julio to mark keep, wrong or noise. Pass `--model` to choose the model; by default it uses Hindsight's configured model if the endpoint serves it.                                                          |

Scores:

- **hit@k:** the share of answerable questions whose answer is within the first k lines the turn received.
- **recall:** the share of an answer's facts found anywhere in those lines.
- **precision:** the share of lines that answer or relate to the question by pattern. A line can be useful without matching a pattern, so read it as a lower bound.
- **stale leaked:** questions where a line that changed or was forgotten reached the turn.
- **duplicate pairs:** line pairs that share at least 60% of their words.
- **not searched:** turns where a Hindsight bank or Graphiti graph did not answer in time or failed, counted from each engine's result.

## Baseline

Runs on `main` (with the eval's hooks, which change no behavior), early morning with Julio idle. Two runs of each suite agreed within a few points; the first is shown.

**Accuracy, 21 questions × 3 passes:**

| Path                         | hit@1 | hit@3 | hit@10 | recall | precision | stale leaked | duplicate pairs per answer | lines per answer |
| ---------------------------- | ----- | ----- | ------ | ------ | --------- | ------------ | -------------------------- | ---------------- |
| Pre-turn recall              | 46%   | 78%   | 81%    | 84%    | 45%       | 0 of 5       | 0.97                       | 16.5             |
| Pre-turn recall, no deadline | 50%   | 78%   | 78%    | 86%    | 45%       | 0 of 5       | 1.05                       | 16.6             |
| `t3_bot_recall` (chief)      | 50%   | 50%   | 94%    | 100%   | 26%       | 0 of 5       | 5.7                        | 90.6             |

The misses are the four messages that are not plain questions: the quoted Behest question found nothing in any pass, and the quoted model-rule question, the watch update and the routine update all missed the deadline. The routine case also fails for a second reason: Julio's instruction about that routine is held only by Honcho, which a routine's turn never asks.

**Speed (ms):**

| Path                    | Step       | p50   | p95    | p99    | not searched |
| ----------------------- | ---------- | ----- | ------ | ------ | ------------ |
| Pre-turn recall, cold   | end to end | 2,052 | 3,005  | 3,007  | 24%          |
| Pre-turn recall, warm   | end to end | 1,947 | 3,004  | 3,005  | 17%          |
|                         | Hindsight  | 1,946 | 3,003  | 3,004  | 17%          |
|                         | Graphiti   | 474   | 836    | 1,584  | 2%           |
|                         | Honcho     | 104   | 493    | 726    | 0%           |
| No deadline             | Hindsight  | 1,926 | 4,946  | 6,575  |              |
|                         | Graphiti   | 489   | 2,422  | 3,032  |              |
| `t3_bot_recall` (chief) | end to end | 3,376 | 10,015 | 10,017 | 14%          |
| Real traffic, 77 turns  | end to end | 2,663 | 3,005  | 3,006  | 40%          |

Cold and warm differ by about 100 ms, so there is no cold start worth chasing at the query level. Service restarts were not measured, since that would mean restarting the live services.

**In production,** from Hindsight's own log: 764 recalls between Dec 2 and 3, of which 209 (27%) were cancelled when Nuko's deadline passed. In Nuko's trace for 01:16 to 02:13 on Dec 3, Hindsight hit the 3 s deadline in 16 of 24 turns. Watch updates were 40% of all recalls, and tests started inside Nuko made another 120 (see [Reliability](#reliability)).

## Where the time goes

Measured, with the test that shows it:

1. **The reranker is most of a Hindsight recall.** A 41-character question on an idle host: reranking 60 candidates took 1,330 ms, embedding the query 58 ms, and the Postgres and pgvector search 38 ms, out of 1,430 ms (Hindsight's per-phase log). Since Dec 2 the live log shows rerank p50 418 ms and p95 2,445 ms, search p50 21 ms and p95 79 ms. The database is not the problem.
2. **Query length sets the rerank cost.** The same bank, one recall: the 41-character question took 1.6 s, 187 characters of watch-update boilerplate 2.0 s, and a 200-character `t3-citation://` link 3.7 s, more than the whole deadline. Before this round's fix, a turn searched with the first 200 characters of the message, whatever they were.
3. **A turn reranks two banks at once.** Own and shared bank together took 2.4 s, against 1.6 s for one bank.
4. **Query embeddings queue behind each other.** The shared embedding server runs one model behind one lock. One embedding takes 66 ms; five identical ones sent together (one turn: two Hindsight banks, two Graphiti graphs and Honcho) make the slowest wait 349 ms. The live p50 for Hindsight's query embedding is 342 ms.
5. **Candidate count is nearly linear.** Hindsight's own `OnnxCrossEncoder` in a scratch process (6 threads, batch 8, real memory texts) took 848 ms for 60 candidates, 432 ms for 30 and 255 ms for 20 with a short query, and 2,150 ms for 60 with the citation link.
6. **Fewer candidates would have kept every answer.** With recall traces, the line that answers each question sat at pre-rerank rank 13 or better in all 17 cases that Hindsight could answer, and at rank 7 or better in 16. The reranker earns its cost in ordering, not in finding: within each bank it put the answer in the top three in 14 of 17 cases, against 7 of 17 in the pre-rerank order, and the pre-rerank order alone still had the answer in its bank's top 10 in 16 of 17.

Ruled out:

- **Transport:** the tailnet HTTPS address took 1.48 s against 1.61 s over loopback.
- **Models on the read path:** Hindsight's `llm_requests` table shows only embedding and reranker calls for recall, so the Codex proxy is not involved in reads.

Hypotheses, each with the test that would settle it:

- **Batch embeddings hold the lock.** Embedding p95 (1,186 ms) comes from batches of retain, consolidation, Graphiti extraction or Hermes's own memory stack. Test: log lock wait and model time separately in `/opt/data/memory-embed/server.py`.
- **`t3_bot_recall` reranks its banks one after another.** The chief's search (p95 10 s) reranks four or five banks; Hindsight's default `HINDSIGHT_API_RERANKER_ONNX_MAX_CONCURRENT` of 1 would run them in turn. Test: time a chief recall with the setting at 2 on a scratch copy of the database.
- **Consolidation's own recalls compete with turns for the reranker.** Test: compare turn rerank times inside and outside the windows when `llm_requests` shows consolidation running.

## Reliability

**What each failure does to a turn,** measured with stand-in engines (`--suite reliability`):

| Scenario                          | turn ms | lines | named as not searched | result                                                       |
| --------------------------------- | ------- | ----- | --------------------- | ------------------------------------------------------------ |
| All engines healthy               | 29      | 3     | –                     | baseline                                                     |
| Hindsight answers after 10 s      | 3,003   | 2     | both Hindsight banks  | the turn waited only Hindsight's 3 s                         |
| Graphiti refuses connections      | 10      | 2     | both Graphiti graphs  | the other engines answered                                   |
| Honcho answers 500                | 7       | 2     | Honcho                | the other engines answered                                   |
| Every engine down, two turns      | 4       | 0     | –                     | "memory unavailable" once, then silence                      |
| Nuko restarts while 5 writes wait | –       | –     | –                     | 0 of 10 writes reached Graphiti and Honcho after the restart |

Graceful degradation works as the spec says. The outbox is the known gap: it lives in memory, and Nuko restarted 107 times between Nov 29 and Dec 3, mostly for updates.

**Which of Julio's messages reached the learning engines** (`--suite coverage`, Nov 29 to Dec 3):

| How the message reached the Bot | messages | in Graphiti | in Honcho      |
| ------------------------------- | -------- | ----------- | -------------- |
| Started its own turn            | 234      | 233         | 233            |
| Steered into a running turn     | 61       | 0           | 0              |
| A command such as `/compact`    | 2        | 0           | 0 (on purpose) |

A message Julio sends while the Bot is working is steered into the running turn by `ProviderTurnControlService.steer`, which never called Nuko's memory hook. Those are 21% of his messages. The outbox's restart gap cost at most the one other missing message.

**Tests and dev servers wrote into Julio's memory.** Agents inside Nuko inherit its `NUKO_*` memory settings, and so does anything they start. A run of `ProviderSwitch.integration.test.ts` sent 52 requests to a stand-in named that way, including 6 Graphiti episodes and 6 Honcho messages. On the live services, Hindsight served 120 test recalls between Dec 2 and 3, Honcho holds 6 test messages in `chat-home-bot` and 7 from a dev Replay Bot (`chat-b0700001-0000-4000-8000-000000000004`), and drew three conclusions about Julio from them, such as "julio reports that Home still works as of November 29, 2026". Graphiti has graphs for the same two test Bots (`nuko-bot-home-bot`, `nuko-bot-b0700001-0000-4000-8000-000000000004`).

**The model proxy fails sometimes, and the engines mostly recover.** On Dec 2 at 18:31 a Honcho dream failed on `503 auth_unavailable`, and from 21:06 to 21:09 Graphiti's extractions failed the same way; the outbox retried them.

## Dreaming

**Both engines already consolidate,** which answers check 2 of #193:

| Engine          | What runs                                                                                                                                    | Output                                                                                                                                                                                                                                                                                 | Cost                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hindsight 1.3.0 | Consolidation after each save                                                                                                                | Nico's bank: 299 raw facts, 709 observations. 74 observation pairs share 70% or more of their words; none repeat word for word. 4 facts failed consolidation. The check for numbers an observation adds to its facts found none that were real (its one hit was the 1 in "1Password"). | Last 24 h: 33 consolidation calls (342,000 input and 24,000 output tokens) and 33 extraction calls (100,000 and 14,000), on gpt-6.1-sol and since Dec 3 gpt-6.2-sol |
| Honcho 3.6.2    | Dreamer, on by default (`ENABLED = True`; `DOCUMENT_THRESHOLD` 50, `IDLE_TIMEOUT_MINUTES` 60, `MIN_HOURS_BETWEEN_DREAMS` 8, none overridden) | 4 dreams since Nov 30, each about 75 s: 8 to 10 conclusions created and at most 1 removed per run; 1 failed. 369 explicit, 19 inductive and 10 deductive conclusions in all.                                                                                                           | Not recorded by Honcho                                                                                                                                              |
| Graphiti        | No consolidation; facts end when a newer one contradicts them                                                                                | Nico's graph: 2,290 facts, 191 ended                                                                                                                                                                                                                                                   | Extraction only: p50 59 s per message in Nuko's trace (6 messages)                                                                                                  |

The ratio of 2.4 observations per fact says Hindsight's consolidation adds more than it merges. The near repeats are the cost: about one duplicate pair reaches each turn.

**The replay test (check 1 of #193),** run twice over Nico's last 14 days (565 lines, 135 from Julio, capped at 400,000 characters):

- Each run took about 35 s and 122,000 input and 1,250 output tokens on gpt-6.2-sol.
- Both runs returned 10 proposals. All 20 cited a message that exists and quoted it word for word, and every proposed instruction was backed by Julio's own message.
- About 7 of the 10 themes came back in the second run: his model and effort rule, Opus over Fable, the AHF mail webhook, nightly catch-ups, settling finished workers, and monitoring the other Bots.
- At least one proposal per run repeats a saved fact. "High effort for Opus and Fable" restates Julio's model rule in the shared bank, but scores only 25% word overlap with it, so word overlap cannot judge redundancy. Julio's keep, wrong or noise marks are the real score, and the reports in `evals/runs/memory/` list each proposal for that.

## Ranked plan

Ordered by expected gain for cost. "Moves" names the eval number each item should change.

| #   | Change                                                                                                                                                                                                     | Expected gain                                                                                                                                                                             | Cost                                                 | Risk                                                                                                      | Moves                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1   | **Done:** search with the message's words, without links, ids and wake boilerplate                                                                                                                         | Measured on real traffic: turns that lost a bank 40% to 3% (busy host) and 9% to 1% (quiet host), p50 2.7 s to 1.8 s and 1.8 s to 1.3 s; on the cases hit@3 78% to 83%, recall 84% to 92% | Small (one function)                                 | A link label or id that mattered is left out                                                              | traffic missed %, live hit@3                                  |
| 2   | **Done:** learn steered messages                                                                                                                                                                           | Measured: 61 of 61 missing now reach both engines; coverage 79% to about 99%                                                                                                              | Small                                                | Low: writes are deduplicated by message id                                                                | coverage, steered row                                         |
| 3   | **Done:** keep server tests away from live memory                                                                                                                                                          | Measured: 52 requests from one test file to 0                                                                                                                                             | Small                                                | None                                                                                                      | stand-in request count                                        |
| 4   | **Setting:** rerank 20 Hindsight candidates instead of 60                                                                                                                                                  | Rerank about 3× faster (848 to 255 ms in scratch); estimated Hindsight p50 1.8 s to about 1.0 s                                                                                           | A line in `hindsight.env` and a restart              | Answers ranked past 20 before reranking; none were in 17 cases. Use 30 if hit@3 drops.                    | live Hindsight p50 and p95, hit@3                             |
| 5   | **Setting:** let the embedding server share one embedding among identical requests in flight, cache recent single texts, and serve single texts before batch slices                                        | Estimated query embedding p50 342 ms to about 70 ms, about 280 ms off every turn                                                                                                          | About 30 lines in `/opt/data/memory-embed/server.py` | Low; batch callers wait a little longer                                                                   | `generate_query_embedding` phase in Hindsight's log, live p50 |
| 6   | **Proposal:** keep `NUKO_*` memory settings and keys out of the environment agents get                                                                                                                     | Covers dev servers, which item 3 does not, and keeps memory keys out of agent shells                                                                                                      | Medium: provider launch code is upstream's           | An agent that needs memory must use the Bot tools                                                         | test recalls in Hindsight's log                               |
| 7   | **Proposal:** a fast local index in front of the engines for the turn path: Hindsight observations and current Graphiti facts per Bot in memory, refreshed after each save, ranked without a cross-encoder | Estimated 70 ms instead of 1.8 s (about 25×). The pre-rerank order kept 16 of 17 answers in their bank's top 10.                                                                          | Large                                                | Staleness between refreshes; answers rank lower without the reranker (top three in 7 of 17 instead of 14) | live p50, hit@3, hit@10                                       |
| 8   | **Proposal:** start recall when the message is stored and reuse a thread's result for 10 minutes when the query is the same                                                                                | 36% of wake turns start within 2 minutes of the previous turn in the same thread, and 75% within 10                                                                                       | Medium                                               | A reused result misses a save made in between                                                             | traffic p50 for wakes                                         |
| 9   | **Proposal:** durable outbox in a file under `~/.nuko`, replayed at start                                                                                                                                  | Restart scenario 0 of 10 to 10 of 10; live gain small (at most 1 message in 4 days)                                                                                                       | Medium                                               | Duplicate sends, already harmless                                                                         | reliability restart row                                       |
| 10  | **Setting:** upgrade Hindsight to 1.3.1 and Honcho to 3.7.0                                                                                                                                                | Reliability fixes for consolidation outages, messages saved but never derived, and deriver output nested by a proxy                                                                       | An upgrade each                                      | 1.3.1 runs date parsing on every query; time it                                                           | the whole eval before and after                               |
| 11  | **Proposal:** let a wake turn see Julio's instructions about it, by asking Honcho with the routine or worker title, or by having the dream copy his standing instructions into shared memory               | The routine case goes from 0% to found                                                                                                                                                    | Small to medium                                      | Honcho's lines about Julio reach turns he did not start                                                   | the `routine-probe` case                                      |
| 12  | **Proposal:** turn memory's invariants into property tests (below)                                                                                                                                         | Catches the regressions this round fixed by hand                                                                                                                                          | Small each; needs `fast-check`, a new dev dependency | None                                                                                                      | none; prevents regressions                                    |
| 13  | **Proposal:** fewer, better lines per turn: a smaller character budget or a reranker score floor                                                                                                           | Precision is 45 to 49% with 16.5 lines per answer                                                                                                                                         | Small                                                | Lower recall                                                                                              | live precision against recall                                 |
| 14  | **Dreaming:** decide on build step 2 of [the dreaming design](dreaming.md) after Julio marks the replay proposals; re-measure Hindsight's observation repeats after the upgrade in item 10                 |                                                                                                                                                                                           |                                                      |                                                                                                           | replay keep rate, dreaming repeats                            |

**Invariants worth proving as properties,** each from a bug memory has had or nearly had:

- The turn query is at most 200 characters, holds no `://`, and cleaning it twice changes nothing.
- No engine receives text that `holdsSecret` flags, for any message with a token inserted anywhere.
- `nearDuplicate` is symmetric, and adding a negation or connector never makes two lines match.
- `mergeRecalls(…, "current")` never returns a stale line and never drops a line that has no near repeat.
- The memory text a turn appends stays within its character budget, and every recalled line in it is valid JSON.
- An outbox sends in order, never holds more than its limit, and never sends an item `cancel` reported as `queued`.
- Every message Julio types reaches each learning engine once, whether it starts a turn or is steered.
- After `t3_bot_remember` returns, the next `t3_bot_recall` finds the fact. Hindsight retains synchronously; Graphiti and Honcho are minutes behind by design. Test this one against a scratch bank.

## Settings for Nico to apply

None of these were changed during the eval. After each, run `vp run nuko:memory-eval --suite live,traffic --state-db <fresh copy>` and compare with the baseline above.

1. In `~/.nuko/memory/hindsight.env`, set `HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW="20"` (now 60) and restart `nuko-hindsight`. If hit@3 drops below 85%, use 30.
2. In `/opt/data/memory-embed/server.py`, have identical inputs in flight share one embedding, keep a small cache of recent single-text embeddings, and serve single-text requests before batch slices. It is outside this repo and also serves Hermes's memory stack.
3. Upgrade Hindsight to 1.3.1 and Honcho to 3.7.0, with the eval before and after.
4. Ask Julio before deleting the test data that reached live memory: Honcho sessions `chat-home-bot` and `chat-b0700001-0000-4000-8000-000000000004` with the three conclusions drawn from them, and Graphiti graphs `nuko-bot-home-bot` and `nuko-bot-b0700001-0000-4000-8000-000000000004`.

## Changes made

Each is its own pull request with the eval before and after in its description. None is merged.

- [#240](https://github.com/nuko-nova-dynamics/nuko/pull/240): the eval harness and this doc.
- [#241](https://github.com/nuko-nova-dynamics/nuko/pull/241): a turn searches memory with the message's words, and the memory secret check reads the words, comment and surrounding text a quote carries in its link.
- [#242](https://github.com/nuko-nova-dynamics/nuko/pull/242): learn the messages Julio steers into a running turn.
- [#243](https://github.com/nuko-nova-dynamics/nuko/pull/243): server tests never reach the memory engines an agent's environment names.

## Sources

Read in this session: the installed source of Hindsight 1.3.0 (`hindsight_api/api/http.py`, `config.py`, `engine/cross_encoder.py`), Honcho 3.6.2 (`src/config.py`), graphiti-core 0.32.1 and Nuko's Graphiti service ([`server.py`](../../../scripts/nuko/graphiti/server.py)), and the embedding server at `/opt/data/memory-embed/server.py`.

Read by a research agent and not re-read here, so treat them as pointers:

- Release notes: [Hindsight 1.3.1](https://github.com/hindsightai/hindsight/releases/tag/v1.3.1), [Hindsight 1.3.0](https://github.com/hindsightai/hindsight/releases/tag/v1.3.0), [Honcho 3.7.0](https://github.com/plastic-labs/honcho/releases/tag/v3.7.0), [Graphiti 0.32.1](https://github.com/getzep/graphiti/releases/tag/v0.32.1).
- Hindsight docs: [retrieval](https://raw.githubusercontent.com/hindsightai/hindsight/main/hindsight-docs/docs/developer/retrieval.md), [performance](https://raw.githubusercontent.com/hindsightai/hindsight/main/hindsight-docs/docs/developer/performance.md) (which calls the reranker candidate cap the biggest CPU lever), [models](https://raw.githubusercontent.com/hindsightai/hindsight/main/hindsight-docs/docs/developer/models.mdx), and the [`hs-rerank-1` model card](https://huggingface.co/hindsight-ai/hs-rerank-1).
- Honcho's [reasoning docs](https://honcho.dev/docs/v3/documentation/core-concepts/reasoning).
- Other memory systems, all vendor- or author-reported: [Mem0](https://arxiv.org/abs/2504.19413) reports search p50 0.148 s and p95 0.200 s against 0.513 and 0.778 s for Zep; the [Zep paper](https://arxiv.org/abs/2501.13956) and [Zep's performance guide](https://help.getzep.com/performance) (warm the graph before a likely search); [LongMemEval](https://arxiv.org/abs/2410.10813) (time-aware query expansion for facts that change); [sleep-time compute](https://arxiv.org/abs/2504.13171).
- Embedding quality: [multilingual E5](https://arxiv.org/abs/2402.05672), where small scores 60.8 and large 66.5 nDCG@10 on MIRACL.
