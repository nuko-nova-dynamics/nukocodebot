# T3 Code / Nuko

Monorepo: `apps/server` (package `t3`), `apps/web`, `apps/desktop`, `apps/mobile`, `apps/mobile-nitro`, `packages/contracts`, `packages/shared`, `packages/client-runtime`.

Failure here means a Bot or worker thread loses its messages or work, or an agent acts on the wrong thread, checkout or machine.

## Safety traps

1. Never kill processes by pattern (`pkill -f`, `pgrep | kill`). Kill only PIDs you spawned, or a port owner from `ss -H -ltnp` after verifying `/proc/<pid>/cwd` is this worktree.
2. Never start a server against or mutate `~/.t3/userdata` or `~/.nuko/userdata`.
3. Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev; Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`.
4. Upstream docs and skills say `.t3` and `~/.t3`; in Nuko these are `.nuko` and `~/.nuko`.

## Commands

- Test specific files: `vp test run <files>`
- Format, lint and typecheck: `vp run check <paths>` (one pass with the Effect rules; plain `vp lint` and `vp check` fail on the unknown `effecttsgo` plugin)
- Pre-push check: `vp run check:changed`
