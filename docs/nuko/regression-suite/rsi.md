# Regression suite: RSI (self-improvement)

Protected regression tests for the RSI loop: `apps/server/src/nuko/regression/rsi/`.

Each test title starts with the fix it guards, and the line above it links that fix. Base: `8d9659da83`.

## Known failures

None.

## Verification of candidates

| Fix  | Bug it fixed                                                                                                                                                                                         | Tests (`regression/rsi/…`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #683 | Production RSI never ran a verifier, so every candidate that passed its holdout sat until the 2-hour pending timeout rejected it as "Verifier timed out", with no verifier thread or model recorded. | `autoVerifier`: 15 tests prefixed "#683" (approve, reject, a candidate evaluated before a restart, no self-verification of an auto-safe policy, never a Claude model, never a stale dream model, skipping a disabled fallback, yielding to a reviewer bound during the call, no call while autonomy is paused, no call once the daily experiment budget is spent, the prompt carrying the exact change and the policy it replaces, an answer with no verdict still counting its tokens as spend, a software change left for a reviewer who can read its diff, a Bot whose model cannot run without tools verifying on its dream model, and a call that reports no usage counting as unpriced spend) |
