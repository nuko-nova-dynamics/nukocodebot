---
name: test-t3-app
description: Test T3 Code's web and desktop UI through its built-in Browser panel against isolated development state. Use for browser verification, browser pairing recovery, and test fixtures. Use test-t3-mobile for native mobile verification.
---

# Test T3 web and desktop

Use T3's built-in Browser panel (for mobile, use [test-t3-mobile](../test-t3-mobile/SKILL.md)).

## Start & drive turns

- Reuse this task's healthy dev server or start `vp run dev` (worktree `.nuko` state). Read [references/sqlite-fixtures.md](references/sqlite-fixtures.md) only when inspecting/seeding SQLite (stop the server before direct writes). <!-- nuko: -->
- Drive turns for free via `Replay (dev)` (`showcase` covers thinking, plan, tool calls, approval, markdown): `window.t3dev.replay("showcase")` via `preview_evaluate`, `Ctrl+Alt+Shift+R`, or `node apps/server/src/bin.ts thread start --base-dir .nuko --provider devReplay --model showcase <project> "go"`. <!-- nuko: -->

## Browser panel recovery & verification

1. Call `preview_status`. If no tab can be automated, call `preview_open` — even when status reports `available: false` or `tabId: null` (that just means no tab exists yet). Only declare unavailable if the tools are absent or `preview_open` itself fails.
2. Navigate to the startup pairing URL with `preview_navigate`, then use `preview_snapshot` and interaction tools. Mint a fresh pairing token with `node apps/server/src/bin.ts pair` if expired.
3. Inspect the rendered UI end-to-end as a user and iterate until clean. Keep the server and panel running across assistant turns while the user inspects.
