# Testing

Mechanical test hygiene (no jsdom, no real-time waits/polling/wall-clock deltas, no frame waits, no per-test timeouts/unreasoned skips, no test-in-loop, no manual Effect runtime, disposable `await using screen = await render(...)`, no `agent.act`/`agent.assert` in scenarios, `retry: 0`) is enforced by `oxlint-plugin-t3code` and `vite.config.ts`.

## What to test

- Test behavior that can break: orchestration and event-sourcing, provider protocol translation, auth/permission guards, persistence/migrations, external-format parsing, race fixes, and logic changed by a bug fix. Skip tests for what types already guarantee, trivial logic, copy text, smoke runs, mock-call mirrors, callback wiring, and static markup.
- Extend an existing test or table before adding a new `it`.
- Test at the lowest layer that fails on `main`. Do not repeat the same case in wrapper tests or across web and mobile copies.
- Write `*.browser.test.tsx` only for behavior needing a real browser (layout, scrolling, focus/pointer input, real workers, hook wiring). Put pure component logic in `*.logic.test.ts` (milliseconds vs seconds).
- In review, ask for a missing test only when it catches a real regression; flag low-signal tests with a concrete fix (fold, delete, lower layer, or move to `*.logic.test.ts`).
- Backend behavior changes ship with focused tests. Bug-fix proof: logic/data/state/protocol bugs get a minimal failing test first; purely visual bugs get before/after captures and no test; server-only fixes ship the test plus a short runtime transcript.

## Async work & browser tests

- Drain server side effects with `OrchestrationEffectWorkerV2.drain` or await the specific persisted event / `Deferred` / `Queue`. Use `it.effect` (`TestClock`); reserve `it.live` for subprocess or network fixtures.
- `vi.mock` factories must not spread a real module that pulls in Shiki or diff workers.
- Browser tests (`apps/web/test/render.tsx`):
  - Acquire post-mount resources (fake timers, post-mount spies) _after_ `await using screen = await render(...)` so they dispose before unmount; acquire first-render dependencies before.
  - Helpers that render and then await/click wrap the screen in `AsyncDisposableStack` and `move()` it out on success so failures still unmount.
  - `rerender` requires a fresh element each call; avoid module-level mutable state (reset shared mock state via a `setup()` call per test).
  - Pass `router: false` only with a one-line comment explaining why.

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
