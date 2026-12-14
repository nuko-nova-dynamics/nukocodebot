# Nuko standing rules

Nuko is the owner's private build of T3 Code following upstream's nightly `main`. See [Bot internals](../internals/bots.md) and [Catching up](./CATCHING-UP.md).

To run Nuko yourself and set up its optional services (shared memory, 1Password, instabox, a model proxy), see [Getting started](./getting-started.md).

## Rules for every change

1. **Minimal upstream touch.** Edit Nuko-owned modules (`nuko` folders and the `ownedBotPaths` list in [`scripts/nuko/merge.ts`](../../scripts/nuko/merge.ts)) directly. In shared upstream files (orchestration, routes, migrations, client wiring), add only an import and one call marked `// nuko:`. Catch-up preserves Nuko's files at owned Bot paths and drops upstream additions inside owned Bot folders, reporting collisions to the owner.
2. **Additive data.** Keep Nuko schema changes optional/defaulted and existing Nuko databases readable across upgrades. Nuko SQLite tables use `CREATE TABLE IF NOT EXISTS` outside upstream's numbered migrations so migration numbers never collide on catch-up.
3. **Upstream rules apply.** Follow `AGENTS.md` (hit every surface; `vp run check:changed` before pushing; tests next to code).
4. **The owner's definition wins** where upstream disagrees (e.g. a Bot handles work covered by its own tools directly, and all Bots share memory).
5. **Never touch live installs.** `~/.t3/userdata` is the official app; `~/.nuko` is Nuko's live install. Dev runs use `--home-dir ~/.nuko/dev --no-seed`.
6. **Model-facing text and evals.** Keep Bot instructions and tool descriptions short and add Nuko eval cases only to `evals/mcp-tool-use/cases/nuko.ndjson` (never upstream `.ndjson` files, which conflict on catch-up).
7. **Standing authorization for package briefs.** The owner's standing request (2026-11-29: "Yes stop asking me") covers every package brief the lead thread sends to a thread in the Nuko project: work in your own worktree, run isolated test servers on your own ports/data folders, and open one pull request for the package. That satisfies `AGENTS.md`'s explicit-request rule. It covers nothing else: never merge, deploy, touch a live service or installed Nuko, spend money, or act for the owner outside the repository. Stop and ask only when the brief needs a product decision from the owner. The same standing authorization covers read-only cross-model reviews requested by the lead thread (the writer never approves its own PR).

## Linux host prerequisite for server tests

Linux hosts running the full `apps/server` suite need Playwright's Chromium shell installed:

```sh
node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium
```

If `ldd` reports missing shared libraries on `chrome-headless-shell`, run `install-deps chromium` as root.
