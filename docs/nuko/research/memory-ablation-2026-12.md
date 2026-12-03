# Memory engine ablation, December 2026

What each of Nuko's three memory engines (Hindsight, Graphiti, Honcho) adds to recall, measured before anyone removes one. Run on hermes-home on 2026-12-03 between 17:53 and 18:15 UTC against the live services, with read-only queries. No engine setting was changed and no engine was turned off on the live server; the eval leaves an engine out by not building it.

## Short answer

- **Hindsight carries recall.** Alone it matches all three engines on pre-turn recall (92% recall, 83% hit@3), and it is 50 to 200 ms faster at the median (traffic, cold and warm passes) with 12% fewer memory tokens per turn.
- **Graphiti added no answer** on these 18 answerable questions that Hindsight did not already give, on either path. Alone it finds 56%.
- **Honcho added one answer,** on the chief's `t3_bot_recall` search: Julio's instruction about a routine, which only Honcho holds. That is the gap between 94% and 100% tool recall. Alone, Honcho finds 22%, and it is the cheapest engine (0.1 to 0.2 s, about 160 memory tokens per turn Julio started).
- **Recommendation:** keep Hindsight. Graphiti is the first candidate to cut, but only after a few cases that ask what changed and when, which is what Graphiti is built for and what this case set barely tests. Keep Honcho for now: it is the cheapest engine and the only one that answered the routine question.

## Results

21 questions with known answers ([`cases.ts`](../../../apps/server/scripts/nuko-memory-eval/cases.ts)), 18 of them answerable (the others check that changed or forgotten facts stay out), 3 passes through the same pre-turn code a Bot turn runs, then one pass through `t3_bot_recall` as each case's Bot calls it. "Traffic" replays the last 78 messages that started a Bot turn, from a copy of Nuko's database. Scores are defined in [memory-eval-2026-12.md](memory-eval-2026-12.md#how-to-run-it).

**Pre-turn recall (live budgets):**

| Engines              | hit@1 | hit@3 | hit@10 | recall | precision | p50 ms, cold / warm | p95 ms, cold / warm | traffic p50 / p95 ms | memory tokens per turn (traffic) |
| -------------------- | ----- | ----- | ------ | ------ | --------- | ------------------- | ------------------- | -------------------- | -------------------------------- |
| All three (baseline) | 59%   | 83%   | 89%    | 92%    | 50%       | 1,117 / 1,185       | 1,461 / 2,236       | 1,239 / 2,299        | 452                              |
| Hindsight            | 61%   | 83%   | 94%    | 92%    | 41%       | 983 / 985           | 1,603 / 1,432       | 1,183 / 1,999        | 396                              |
| Graphiti             | 22%   | 50%   | 56%    | 56%    | 42%       | 307 / 317           | 437 / 414           | 319 / 566            | 362                              |
| Honcho               | 17%   | 22%   | 22%    | 22%    | 55%       | 166 / 106           | 232 / 162           | 1 / 188              | 67                               |
| Hindsight + Graphiti | 61%   | 83%   | 89%    | 86%    | 50%       | 1,429 / 1,348       | 1,746 / 2,754       | 1,218 / 1,760        | 396                              |
| Hindsight + Honcho   | 61%   | 83%   | 94%    | 92%    | 43%       | 998 / 1,024         | 1,235 / 1,408       | 1,407 / 2,624        | 439                              |
| Graphiti + Honcho    | 22%   | 50%   | 56%    | 56%    | 46%       | 368 / 371           | 1,503 / 478         | 339 / 541            | 418                              |

**`t3_bot_recall` (the chief searches every Bot's memory):**

| Engines              | hit@3 | recall | p50 / p95 ms  | memory tokens per answer |
| -------------------- | ----- | ------ | ------------- | ------------------------ |
| All three (baseline) | 61%   | 100%   | 3,132 / 8,571 | 3,085                    |
| Hindsight            | 61%   | 94%    | 2,260 / 7,521 | 1,572                    |
| Graphiti             | 44%   | 78%    | 462 / 1,321   | 1,373                    |
| Honcho               | 33%   | 33%    | 102 / 356     | 253                      |
| Hindsight + Graphiti | 61%   | 94%    | 2,150 / 6,913 | 2,945                    |
| Hindsight + Honcho   | 61%   | 100%   | 2,272 / 6,217 | 1,824                    |
| Graphiti + Honcho    | 50%   | 83%    | 475 / 1,576   | 1,623                    |

No configuration leaked a changed or forgotten fact (0 of 5 in every run), so Graphiti's dated facts were not needed for that here; Nuko's own staleness check already drops those lines.

**Per question.** Every question any configuration answered before a turn, Hindsight alone answered too. Graphiti alone answered 10 of 18 and Honcho alone 4 of 18, all of them also answered by Hindsight. The one question no configuration answers before a turn is the routine update: Julio's instruction is held only by Honcho, and a routine's turn never asks Honcho because Honcho is asked only with Julio's own words. That same question is the one Honcho adds on `t3_bot_recall`.

**Reading the numbers.**

- Token counts are the characters of memory added to the prompt divided by four, an estimate of what each turn pays to read memory. They do not include what the engines spend on their own models: Hindsight's extraction and consolidation used about 480,000 tokens in 24 hours ([memory-eval-2026-12.md](memory-eval-2026-12.md)). Graphiti and Honcho also call a model for each write; this eval did not measure that.
- Honcho's traffic p50 of 1 ms is real: Honcho is not asked on turns a wake, routine or watch update started, which are 45 of the 78, so those turns wait for no engine.
- Each configuration ran once. Latency moved by a few hundred ms between runs that searched the same Hindsight banks (for example 983 ms alone against 1,429 ms with Graphiti), more than Graphiti's own 300 ms; the engines share one embedding server, which queues ([memory-eval-2026-12.md](memory-eval-2026-12.md#where-the-time-goes)), but one run each cannot separate that from noise. The Hindsight + Graphiti recall of 86% against 92% is one question, "which model do Hindsight and Honcho use now?", missed in every pass, including the one with no deadline. Hindsight alone ranked its answer 9th of 13 lines; merged with Graphiti's lines it never reached the turn, while all three engines together did include it. The eval does not record why.
- 18 answerable questions is a small set. A difference of one question is about 6 points of recall.

## How it was run

```sh
sqlite3 "file:$HOME/.nuko/userdata/statev2.sqlite?mode=ro" ".backup /tmp/statev2.sqlite"
cd apps/server
for engines in hindsight,honcho,graphiti hindsight graphiti honcho \
  hindsight,graphiti hindsight,honcho graphiti,honcho; do
  node scripts/nuko-memory-eval/run.ts --suite live,traffic \
    --state-db /tmp/statev2.sqlite --engines "$engines"
done
```

`--engines` leaves the other engines out of the eval only; it applies to the `live` and `traffic` suites. Each run writes its report to `evals/runs/memory/` unless `--out` is given.
