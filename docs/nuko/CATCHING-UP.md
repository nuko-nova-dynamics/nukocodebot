# Catching Nuko up to upstream

## This merge

1. Start from Nuko's `origin/main` at `b4c81c0acc`. Run `git fetch upstream`.
2. Run `git merge --no-ff --no-edit upstream/feat/coordinators-v2` (`9463416ae2`).
3. Run `git merge --no-ff --no-commit upstream/main` (`fa02e0d781`). Read
   `git log -p` from the merge base to each parent for overlapping code.
4. Combine the catalog entries by key, preserving each side's translations. Keep
   both manifest dependencies, start with main's lockfile, and run
   `vp i --no-frozen-lockfile` with `$HOME/.local/share/vite-plus/bin` on PATH.
   Check the resulting lockfile against main. The only additions were for
   `open-bot-avatar` in the catalog and its two importers.
5. Run `vp run --filter @t3tools/web --filter @t3tools/mobile i18n:generate`,
   format the web catalogs with `vp fmt`, then run `vp run i18n:check`.
   The generator also updates Polish, which main added.
6. Compare both migration manifests with the pre-merge manifest. The recorded
   names agree through 119. Keep main's 120, `PeerLinkReachabilityErrors`.
7. Stage the resolutions and commit the second merge. Use the pinned Node
   version from `package.json` for `vp run check:changed origin/main` and
   `vp test run` for the Bot and conflict suites.
8. Install and run the pre-merge commit in a detached worktree. Run both builds
   in turn with `vp run dev --home-dir <disposable-home> --no-seed` and stop
   the first with Ctrl-C before reusing its database. Use a home outside Git
   so the scratch project is available. Confirm migration 120 runs, existing
   threads reopen, and a new Bot and normal thread can run with Replay (dev).
9. Push the branch to `origin` and open one PR against Nuko's `main`.

## Files that conflicted

- In each of `apps/{web,mobile}/src/i18n/translations/`, the files were
  `de.json`, `en.json`, `es.json`, `fr.json`, `ja.json`, `ko.json`,
  `pt-BR.json`, `ru.json`, `sv.json` and `zh.json`.
- `apps/server/src/mcp/{McpHttpServer.ts,advertisedJsonSchema.test.ts}`
- `apps/server/src/orchestration-v2/{Orchestrator.ts,Orchestrator.control-reads.test.ts}`
- `apps/web/src/components/{ChatView.tsx,Sidebar.tsx}`
- `apps/web/src/hooks/useThreadActionMenu.test.ts`, `apps/web/package.json`
- `pnpm-lock.yaml`

## Nightly job

- Run around 4 AM when idle. Fetch both refs, record their SHAs, and compare
  each with the previous accepted SHA so the job detects a rewritten branch.
- Run both merges in an isolated worktree. If a conflicted source file differs
  on the Nuko side only because of the generated product name, take upstream's
  version. Send other source conflicts and changed migration IDs or names through
  one repair attempt. Preserve hand-written identity and service defaults.
- After the merges, run `vp run nuko:rebrand`, then
  `vp test run scripts/lib/nuko/rebrand.test.ts`. The test runs the rebrand command
  in check mode across the checkout. Update the adjacent rules file when an
  upstream reference needs an exception.
- Regenerate the web, mobile, and desktop catalogs and the lockfile from the
  merged inputs. Preserve translations from both sides and run `vp run i18n:check`.
- Run the changed-file checks, Bot tests, and the old-to-new database smoke
  test. Build only after validation. If the attempt fails, keep yesterday's
  build active and have the chief report the failed step and the upstream SHAs.
