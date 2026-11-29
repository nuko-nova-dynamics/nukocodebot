# Nuko service

On each host, run `scripts/nuko/install-service.sh` from a permanent Nuko checkout. Add `--catch-up` on the one host that publishes catch-ups. The server binds to loopback on port 4773. On Linux the user manager needs to remain running after sign-out. On macOS the jobs run in the logged-in user's launchd session.

The installer builds Nuko's `origin/main` and installs the user service and update timer. The catch-up timer tries every 30 minutes from 4:00 to 6:30 AM local time. The update timer tries at 5:15 and 5:45, 6:15 and 6:45, 7:15 and 7:45, and again at 8:00 AM. It waits for a catch-up in progress. A busy machine can try again at the next slot. A finished attempt is recorded for the same night and commits. Both jobs read the live Nuko database for active or queued runs before making changes. Manual runs use the same checks.

The installer creates `~/.nuko/service.env` with mode 600 and preserves any existing file. The server and both jobs load it. Use one literal `KEY=value` per line. Empty lines and lines beginning with `#` are allowed.

- Set `PATH` to include the directories containing `claude` and `codex` along with your usual system paths. Use absolute paths.
- Set `NUKO_NODE` to override the Node executable. Nuko requires the exact version in the checkout's `engines.node` and looks on PATH, in mise, and in fnm's installed versions. For a custom fnm location, set `FNM_DIR`.
- Set `VITE_PLUS_BIN_DIR` if `vp` is outside `~/.local/share/vite-plus/bin`.
- Set `NUKO_HINDSIGHT_URL` for the memory endpoint, `NUKO_HINDSIGHT_SHARED_BANK` for shared memory, and `NUKO_HINDSIGHT_BANK_PREFIX` for default bot banks. `NUKO_HINDSIGHT_BOT_BANKS` accepts a JSON object for explicit bot bank assignments. Set `NUKO_HINDSIGHT_API_KEY` if the endpoint requires it.

For phone access, run the built CLI with Tailscale Serve enabled. Use the one-time pairing token or scan the QR code printed by `pair` on your phone.

```sh
node "$HOME/.nuko/current/apps/server/dist/bin.mjs" pair --base-dir "$HOME/.nuko" --tailscale
```

Use the same pinned Node as the service. The command publishes the loopback server to your tailnet over HTTPS. Pass `--tailscale-serve-port` if the default HTTPS port already serves another app.

Set a default model in Nuko's environment settings for the one repair attempt. The chief is selected from the Bot reporting chain.

Results are in `~/.nuko/catch-up/last.json` and `~/.nuko/update/last.json`. Use `t3_bot_nuko_status` from a Bot to read them. Each result includes its log path.

Each entry point accepts `--dry-run`. It runs in a disposable home, builds or validates there, and leaves the remote branch, installed service and build links alone. Add `--sandbox /path/to/disposable-home --repo /path/to/checkout` when testing against local bare clones inside that home. In sandbox mode, an update can switch its test links without calling the host's service manager.
