# Nuko Scientific Evaluation Harness

`evals/nuko/science/` is Nuko's reproducible evaluation platform for measuring capability preservation, efficiency, and multi-optimization interactions without side effects.

## Components

- [schema.ts](./schema.ts): `NukoReplayTraceV1`, `CapabilityScorecardV1`, `ParetoPointV1`, 13 workload categories, 12 capability dimensions, and zero-secret trace sanitization checks.
- [barrier.ts](./barrier.ts): Four-layer `SideEffectBarrier` enforcing ephemeral/memory storage, blocking `~/.nuko/userdata` and `~/.t3/userdata`, failing closed (`SideEffectViolationError`) on forbidden or unstubbed external calls (send, merge, deploy, push, payment), and restricting network egress to loopback plus an explicit inference endpoint.
- [stats.ts](./stats.ts): Case-level paired differences (counting errored trials as failures), deterministic seeded clustered bootstrap 95% confidence intervals, exact two-sided McNemar tests, and tau-bench `pass^k` consistency.
- [scorecard.ts](./scorecard.ts): Non-collapsed 12-dimension capability scorecard keeping capability separate from efficiency (`usdPerResolvedTask`, `totalTokensPerModelCall`, `cacheHitRate`, `p50`/`p95` latency), three-state verdict (`validated`, `rejected`, `inconclusive`), and combined-arm interaction regression detection.
- [pareto.ts](./pareto.ts): Capability-filtered Pareto frontier (`computeParetoFrontier`) that removes `rejected` and `inconclusive` architectures before dominance checks.
- [manifest.ts](./manifest.ts) and [corpus/holdout.manifest.json](./corpus/holdout.manifest.json): SHA-256 holdout integrity seal verified on every run.
- [runner.ts](./runner.ts): Interleaved AB/BA paired runner, `InteractionMatrixRunner` (solo plus `All_Active`), unified turn pricing, and CLI commands.

## Usage

```sh
node evals/nuko/science/runner.ts verify-integrity
node evals/nuko/science/runner.ts seal-manifest
node evals/nuko/science/runner.ts run-deterministic --out evals/runs/science-det
node evals/nuko/science/runner.ts pareto --inputs a.json,b.json --out evals/runs/pareto
```

Run unit tests:

```sh
vp test run evals/nuko/science/science.test.ts
```

## Holdout Integrity

Protected holdout files and corpus fixtures are sealed in `corpus/holdout.manifest.json`. Modifying any sealed file without resealing fails `verify-integrity` with exit code 2 and forces `verdict: "rejected"` on any scorecard run.
