# Testing

Mechanical test hygiene (no jsdom, no real-time waits/polling/wall-clock deltas, no frame waits, no per-test timeouts/unreasoned skips, no test-in-loop, no manual Effect runtime, disposable `await using screen = await render(...)`, no `agent.act`/`agent.assert` in scenarios, `retry: 0`) is enforced by `oxlint-plugin-t3code` and `vite.config.ts`.

## What to test

- Proof is not a permanent test. Record every fix's proof in the PR's Verification section (repro command, temporary test, scenario run, runtime trace, or before/after captures). Delete temporary proof tests before committing unless they clear the keep bar. Zero new tests is a valid outcome for narrow fixes.
- Keep bar: commit a new test (or table row) only when both hold: (1) it catches a realistic regression that types, schemas, lint, and existing tests miss; (2) normal users would hit it and we would hotfix it, or it guards a high-consequence area (security/permissions/secrets, data loss/corruption, stuck/lost runs, protocol correctness, migrations, git/worktree safety, a documented perf/budget guard).
- Leave out: what types or schemas guarantee, trivial logic, smoke runs, mock-call mirrors, callback wiring, static markup, exotic edges (rare encodings, harmless symlink swaps or races), UI cosmetic/copy/ordering/threshold/focus/scroll-hide tweaks, one-off typo or null guards, dev/CI tooling scripts, and redundant `.each` rows taking a kept row's branch.
- Backend changes to orchestration, persistence, auth, git/worktree safety, or provider protocol main flows ship with focused tests.
- Extend an existing test or table before adding a new `it`; almost never add a standalone test file (especially `*.browser.test.*`) for one bug fix. Test at the lowest layer that fails on `main`; when a shared helper fixes several call sites, test one representative caller, not wrappers or web and mobile copies.
- Write `*.browser.test.tsx` only when the behavior clears the keep bar and needs a real browser (real workers or a critical component wired to its hooks). Put logic a component calls in `*.logic.test.ts` (milliseconds vs seconds). Visual, layout, threshold, scroll-hide, or focus polish gets before/after captures and no test.
- In review, a request for a test must name the realistic regression and why existing checks miss it; never request tests for exotic edges, cosmetic tweaks, or optional nits. Flag new tests that fail these rules with a concrete fix (delete, fold into an existing case or table, keep one layer, or move pure logic out of a browser test).

## Server test layout

Keep `apps/server/` tests grouped by kind and named in `PascalCase` so duplicates are easy to spot before adding a case:

- **Domain behavior & regressions (`apps/server/stories/<Domain>.story.ts`):** One flat folder; specs and `[#NNNN]` regressions live together in the same domain file instead of separate `specs/` and `regressions/` trees.
- **Recorded provider replays (`apps/server/replays/<Provider>.replay.test.ts`):** Transcript replay suites live here, not inside `testkit/`.
- **Wire & SQL transfer budgets (`apps/server/benchmarks/`):** Real HTTP/WS/SQLite payload and query-count benchmarks gated by `thread-transfer-report.yml` and `vp run report:wire`.
- **Colocated unit & boundary tests (`apps/server/src/**/<SourceFile>.test.ts`):** Placed beside the source module with exact matching casing. Prefer `Story` in `apps/server/stories/` for multi-step domain behavior rather than adding standalone `*.integration.test.ts` files.
- **Test infrastructure (`apps/server/testkit/`):** Reusable harnesses, `PascalCase` fixtures, recorded transcript data (`testkit/fixtures/`), and the Story DSL engine (`testkit/story/`). Never put `*.test.ts` files inside `testkit/`.
- **Invented days (`apps/server/testkit/days/`):** `vp run nuko:days --seeds 1001-1300 --out after.jsonl` plays invented days of an owner, three Bots, their workers and restarts through the real server code and prints the shortest steps to each fault. For a larger change to how Bots message, queue or restart, play them on `main` and on the change while it is in review, then list the new faults with `vp run nuko:days --compare before.jsonl after.jsonl`. It is not a CI check.

## Async work & browser tests

- Drain server side effects with `OrchestrationEffectWorkerV2.drain` or await the specific persisted event / `Deferred` / `Queue`. Use `it.effect` (`TestClock`); reserve `it.live` for subprocess or network fixtures.
- `vi.mock` factories must not spread a real module that pulls in Shiki or diff workers.
- Browser tests (`apps/web/test/render.tsx`):
  - Acquire post-mount resources (fake timers, post-mount spies) _after_ `await using screen = await render(...)` so they dispose before unmount; acquire first-render dependencies before.
  - Helpers that render and then await/click wrap the screen in `AsyncDisposableStack` and `move()` it out on success so failures still unmount.
  - `rerender` requires a fresh element each call; avoid module-level mutable state (reset shared mock state via a `setup()` call per test).
  - Pass `router: false` only with a one-line comment explaining why.
  - A test of the whole app calls `installFakeEnvironment(threads)`, then `await using app = await openApp(path)` from `apps/web/test/openApp.tsx`.

## Scenarios

Real-app e2e tests in [`scripts/scenarios`](../../scripts/scenarios) (`*.e2e.ts`) using `Replay (dev)` for user-reproducible bug proofs:

```sh
vp run scenarios
vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main --upload-command "ghdrop upload"
```

- One test per file (`WEB` from `./t3.ts` or `IOS` from `./t3-mobile.ts`). Seed projects/threads via `t3.project` / `t3.thread` before `t3.open(...)` and navigate directly unless testing sidebar nav.
- Assert only the broken behavior and capture `app.screenshot("label")` where the bug shows. Pass extra env vars via `T3_SCENARIO_INHERIT_ENV='VAR,PREFIX_*'`. Run one scenario run at a time per checkout.
- `scenarios:prove` exit codes: `0` proved (fails base, passes head), `1` did not prove, `2` app failed to start, `3` failed before assertion. iOS scenarios require `SIMLOCK_AGENT_DEVICE_URL` and `AGENT_DEVICE_DAEMON_AUTH_TOKEN`.
- Scenarios do not cover desktop shell/IPC, Android, real provider protocols, or perf regressions.
