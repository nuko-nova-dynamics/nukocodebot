# Regression suite: RSI (self-improvement)

Protected regression tests for the RSI loop: `apps/server/src/nuko/regression/rsi/`.

Each test title starts with the fix it guards, and the line above it links that fix. Base: `b25b1fa5dc`.

## Known failures

None.

## Verification of candidates

| Fix  | Bug it fixed | Tests (`regression/rsi/…`) |
| ---- | ------------ | --------------------------- |
| #683 | Production RSI never ran a verifier, so every candidate that passed its holdout sat until the 2-hour pending timeout rejected it as "Verifier timed out", with no verifier thread or model recorded. | `autoVerifier`: "#683 production reconcile verifies a holdout-passing candidate on the Bot's model"; "#683 production reconcile records the verifier's rejection and its reason" |
