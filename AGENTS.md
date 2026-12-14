# T3 Code / Nuko

Monorepo: `apps/server` (package `t3`), `apps/web`, `apps/desktop`, `apps/mobile`, `apps/mobile-nitro`, `packages/contracts`, `packages/shared`, `packages/client-runtime`.

## Safety traps

1. Never kill processes by pattern (`pkill -f`, `pgrep | kill`). Kill only PIDs you spawned, or a port owner from `ss -H -ltnp` after verifying `/proc/<pid>/cwd` is this worktree.
2. Never start a server against or mutate `~/.t3/userdata` or `~/.nuko/userdata`.
3. Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev; Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`.

## Commands

- Test specific files: `vp test run <files>`
- Format, lint and typecheck: `vp run check <paths>` (one pass with the Effect rules; plain `vp lint` and `vp check` fail on the unknown `effecttsgo` plugin)
- Pre-push check: `vp run check:changed` (avoid repo-wide suites unless asked; CI runs them)

## Pull requests

- Open a PR only when explicitly asked. For Nuko, a package brief from the lead thread is that request (see Rule 7 in [docs/nuko/SPEC.md](docs/nuko/SPEC.md)). <!-- nuko: -->
- Check `git remote get-url origin` before forge commands. Never commit PR screenshots/assets.
- Model-facing text edits (prompts, MCP tool schemas, title generation) must run relevant evals in [evals/README.md](evals/README.md).
