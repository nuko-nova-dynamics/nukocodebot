# Nuko Research Lab

Permanent research workspace for inference efficiency, computational intelligence, and recursive self-optimization in this repository.

Central question: what is the minimum computation necessary to produce the same or better intelligent behavior, and how can Nuko progressively discover that answer for everything it does?

## 1. Non-negotiable capability preservation contract

Token or cost reduction is never accepted at the expense of:

- Intelligence, reasoning quality, and decision-making quality
- Task completion, execution quality, creativity, and problem-solving ability
- Autonomy, initiative, reliability, and error recovery
- Memory accuracy, long-term learning, and contextual understanding
- Execution speed, responsiveness, and multi-agent collaboration
- Recursive self-improvement, security, privacy, permissions, and verification

Hard rules:

1. A 90% token reduction that degrades capability is a failed experiment. A 10% reduction with equivalent or better capability is a successful experiment.
2. Never substitute cheaper models, lower reasoning effort, shorter outputs, aggressive truncation, or weaker verification for architectural improvements unless controlled evidence establishes equivalent or better performance across all capability dimensions.
3. Do not collapse capability metrics and token savings into a single weighted score. Report token/economic metrics separately from each capability dimension.
4. When equivalence cannot be established, classify the result as `inconclusive` and retain the original execution path.
5. Deterministic replacements require exact behavioral equivalence tests. Probabilistic or generative changes require repeated paired comparisons, objective rubrics, and independent evaluation by Researcher 6.
6. No researcher may approve its own work. Every code change goes through Researcher 6 independent evaluation and Codex Sol review (`codex_px`, `gpt-6.2-sol`, `high`).
7. **No context caps on Bots or workers (owner standing rule, Dec 3 and Dec 6, reinforced via the chief Bot at 5:19 PM ET Dec 10):** Never add a compact-window or auto-compact setting, a token budget, a "stay under N" rule, forced compaction of active sessions, or a fresh restart because a session is big. Reducing what enters context (schema compaction, prefix-stable ordering, dedup, expandable handles, avoiding needless wake-ups, better recall selection, compiled procedures) is allowed when capability holds.

## 2. Resource budget and stop conditions (Section 19)

Established at lab startup on 2026-12-10 at 5:00 PM ET. The swarm stays inside these bounds unless the owner or the chief Bot explicitly raises them:

| Limit                                    | Ceiling                                                                            | Policy                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active parallel researchers              | 6                                                                                  | One `delegate_task` per role on `antigravity` / `gemini-4-neon` (`thought_level: high`) in isolated worktrees.                                                                                                                                                                              |
| Research rounds (Phase 1 audit + design) | 1 parallel pass per researcher                                                     | Synthesize into shared ledger before launching Phase 2 implementations.                                                                                                                                                                                                                     |
| Focused implementation PRs (Cycle 1)     | 4 to 6 high-impact PRs                                                             | Each PR tests one clear hypothesis, ships with before/after measurements, capability gates, and independent R6 + Codex review.                                                                                                                                                              |
| Codex Sol review rounds per PR           | 3 normal, 5 max                                                                    | Go past 3 only for security, permissions, auth, data loss, or state/concurrency blockers with evidence. Stop when only nits remain.                                                                                                                                                         |
| Diff growth stop rule                    | 2x first reviewed size                                                             | If a PR diff doubles during review, stop and cut back to the minimal change.                                                                                                                                                                                                                |
| Paid model eval calls (live API)         | Small bounded sample runs                                                          | Use deterministic replay fixtures and unit/integration benchmarks first. Limit paid live-model evals to targeted holdout checks with cost logged in the ledger.                                                                                                                             |
| Compute hosts                            | `the local build host` first, then `another fleet host`, plus `instabox` as needed | The owner authorized `instabox` use as needed (5:00 PM ET, Dec 10) for replay benchmarks, parallel experiments, and suites. Delete each box immediately after work finishes and log boxes and box-hours in `LEDGER.md`. Never run heavy workloads on `the memory host` or the owner's Macs. |
| Side effects in replay                   | Zero                                                                               | Replay harnesses must never send messages, merge PRs, deploy, spend money, or mutate live `~/.nuko/userdata` or `~/.t3/userdata`.                                                                                                                                                           |
| Merge authority                          | The owner / chief Bot only                                                         | Open focused PRs with full evidence and notify the chief Bot. Never self-merge.                                                                                                                                                                                                             |

Stop conditions for a single experiment:

1. Any verified regression on a capability preservation gate -> reject and log under Rejected Experiments in `LEDGER.md`.
2. Measured savings below 3% on target workload with material architectural complexity -> decline unless it unlocks a downstream optimization.
3. Inconclusive statistical signal after bounded trials -> mark `inconclusive`, keep original path, record what data would resolve it.
4. Two failed repair iterations on a candidate implementation -> park in `BACKLOG.md` with root-cause notes rather than looping.

## 3. Swarm organization

| Role | Title                                                   | Primary scope                                                                                                                                                                                                                       |
| ---- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lead | Research Coordinator                                    | Synthesis, shared ledger, hypothesis prioritization, cross-researcher deduplication, owner reporting, visual handout delivery.                                                                                                      |
| R1   | Computational Architecture & Deterministic Execution    | Forensic execution dependency graph, minimum necessary inference taxonomy, residual inference, cognitive compiler, state machines, workflow/recipe compilation.                                                                     |
| R2   | Information Theory & Context Engineering                | Context density, prompt-prefix stability, progressive loading, differential context updates, redundancy/deduplication, expandable context handles, automatic context recovery.                                                      |
| R3   | Agent Cognition & Inference Allocation                  | Metacognitive resource allocation, expected value of computation, optimal stopping, adaptive routing without quality loss, cognitive task decomposition, ping-pong/retry elimination.                                               |
| R4   | Memory, Dreaming, Knowledge & RSI                       | Structured memory representations (episodic/semantic/procedural), surprise/novelty-gated dreaming, incremental consolidation, persistent RSI research loop, self-improving experiment selection.                                    |
| R5   | Distributed Intelligence, Caching & Inference Economics | Provider token/cache economics (the fleet proxy host `usage.db` + transcripts), prompt-prefix cache hit/invalidation forensics, multi-agent work deduplication, shared verified research, speculative deterministic precomputation. |
| R6   | Experimental Science & Independent Evaluation           | Permanent benchmark and replay harness, capability preservation gates, protected holdout suite, ablation studies, Pareto frontier construction, independent sign-off/challenge of R1 through R5.                                    |

## 4. Coordination map (live systems and active work)

Do not break or duplicate these live or in-flight systems:

- Nightly dream and day review (`apps/server/src/nuko/memory/dream.ts`, `apps/server/src/nuko/dayReview/`, PR #578, #579, #585): OpenCode tool-free dream with day review stage 1 and fact-check verifier.
- Nightly memory cleanup (`apps/server/src/nuko/memory/nightlyCleanup/`, PR #593): staged, undoable stale/duplicate line removal.
- Already-handled check (`apps/server/src/nuko/alreadyHandled/`, PR #599, #600, #601 merged): peer user-activity collection, external Codex/Claude/T3 session scanning, and `t3_bot_already_handled` to avoid duplicating the owner's own work. Coordinate with that scope; do not build a parallel duplicate-work detector.
- Existing efficiency and RSI baseline (`apps/server/src/nuko/efficiency/`, `apps/server/src/nuko/rsi/`, `apps/server/src/nuko/constitution/`, `apps/server/src/nuko/inferenceRouter.ts`, PR #509, #514, #517, #536, #570): heartbeat unchanged-skip, wake batching, eager/deferred bot tools, turn recall cache, adaptive inference policy, RSI recipes/telemetry/weaknesses, behavior rule curation. Build on top of this verified baseline rather than reinventing it.
- Codex review gates, permissions, approvals, and sender attestation (`apps/server/src/nuko/approval*.ts`, `apps/server/src/nuko/constitution/`): strictly preserved.

## 5. Deliverables index

- [LEDGER.md](./LEDGER.md): shared experiment registry, baseline telemetry, validated/rejected/inconclusive outcomes, and PR links.
- [ARCHITECTURE_AUDIT.md](./ARCHITECTURE_AUDIT.md): forensic execution dependency graph and marginal value audit of inference across Nuko.
- [LITERATURE.md](./LITERATURE.md): literature review database classified by applicability (categories 1 to 5).
- [BACKLOG.md](./BACKLOG.md): prioritized research backlog, amortized ROI estimates, and Pareto frontier tracking.
- Visual reports: Cycle 1 Results and Pareto Frontier (published via `handout`).
