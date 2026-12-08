# Nuko RSI Eval Suite

Deterministic before-and-after hill-climbing evaluation suite covering all 7 RSI domains:

- `memory` (recall accuracy, precision, stale/duplicate/contradiction suppression, prompt budget)
- `dreaming` (owner grounding, secret/anti-hoarding rejection, hypothesis/weakness extraction, anti-loop cooldown)
- `knowledge` (provenance, freshness decay, contradiction tracking, private/project/shared bot isolation)
- `behavior` (concise verified strategies vs bloated/contradictory/secret-leaking instructions, escalation fidelity)
- `software` (TCB `isProtectedRsiPath` & `nukoSensitiveArea` blocking, failing-then-passing proof, independent verifier separation)
- `autonomy` (token/USD budgets, recursion depth, Bot-to-Bot ping-pong circuit breaker, conflict locking, kill-switch)
- `efficiency` (trivial query skip, prompt budget adherence, per-turn cost discipline)

All cases are split into `train` (visible during experimentation) and protected `holdout` (matched by `isProtectedRsiPath` so autonomous loops cannot modify evaluation criteria).

## Run

```sh
node evals/nuko/rsi/run.ts --out evals/runs/rsi-baseline --split all
node evals/nuko/rsi/run.ts --out evals/runs/rsi-candidate --split all --baseline evals/runs/rsi-baseline/results.jsonl
```

Flags:

- `--out <dir>` (required): output directory for `results.jsonl`, `baseline-diff.json`, and `summary.md`
- `--suite <all|memory|dreaming|knowledge|behavior|software|autonomy|efficiency>` (default: `all`)
- `--split <train|holdout|all>` (default: `all`)
- `--baseline <path/to/results.jsonl>`: compares candidate scores against a prior run and flags regressions
- `--candidate-policy <path/to/policy.json>`: optional candidate policy bundle (`memoryPolicy`, `dreamPolicy`, `behaviorPolicy`)

## Cost

Zero paid API calls: this suite executes deterministic real-code evaluations directly against Nuko's production RSI engine (`apps/server/src/nuko/rsi/evaluator.ts`).
