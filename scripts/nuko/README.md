# Nuko service

On each host, run `scripts/nuko/install-service.sh` from a permanent Nuko checkout. Add `--catch-up` on the one host that publishes catch-ups. The server binds to loopback on port 4773. On Linux the user manager needs to remain running after sign-out. On macOS the jobs run in the logged-in user's launchd session.

The installer builds Nuko's `origin/main` and installs the user service and update timer. On the catch-up host, `--catch-up` also registers the checkout as a project, creates a 4 AM routine for the chief if absent, and installs the 6:30 AM local fallback timer. Mark an active Bot as chief before setting up the routine. It uses that Bot's configured model. On an existing host, update the running server before rerunning the installer from a checkout that includes these scripts.

To set up just the routine on a running server, run `node scripts/nuko/install-routine.ts` from the checkout with the pinned Node version. Repeating the command finds the existing routine. To move it to another Bot, pause the old routine, copy its one-line instruction, then create a daily 04:00 routine on the other Bot's Routines panel with that instruction and the same checkout project. Delete the old routine once the new one is saved.

The update timer tries at 5:15 and 5:45, 6:15 and 6:45, 7:15 and 7:45, and again at 8:00 AM. It waits for a maintenance command that is running and skips when a thread is active or queued. It installs only commits that pass the accepted upstream history check. See [Catching Nuko up to upstream](../../docs/nuko/CATCHING-UP.md) for the three catch-up commands and how the fallback works.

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

Results are in `~/.nuko/catch-up/last.json` and `~/.nuko/update/last.json`. Use `t3_bot_nuko_status` from a Bot to read them. Each result includes its log path.

Run `nightly.sh --dry-run` to try the clean path in a disposable home without pushing, or `update.sh --dry-run` to test a build without switching links. Use `--sandbox /path/to/disposable-home --repo /path/to/checkout` for a complete rehearsal. Both remotes must be bare clones inside the sandbox. Combine `--dry-run` with `--sandbox` to run the catch-up phases separately without pushing. In sandbox mode an update can switch its test links without calling the host service manager.

## Signed macOS disk image

Run from the checkout on a Mac with Xcode command-line tools, the Developer ID Application identity in the local keychain, and `asc` 7 or later configured for the same team. Use the Node version pinned in `package.json`.

```sh
PATH="$HOME/.local/share/vite-plus/bin:$PATH" NUKO_DESKTOP_SIGN_IDENTITY='Developer ID Application: Nuko Nova Dynamics LLC (8NTMP8848J)' mise exec node@26.13.1 -- vp run dist:desktop:dmg
scripts/nuko/notarize-mac.sh release/Nuko-0.1.13-arm64.dmg
```

Use the `.dmg` filename printed by your build. Omit `NUKO_DESKTOP_SIGN_IDENTITY` for the default ad hoc build.

The notarization command waits up to 30 minutes per submission. It staples the app inside the image, then signs, submits, and staples the finished image. It verifies both and writes the distributable DMG to `release/notarized/` beside the original build artifacts.

Packaged Nuko on macOS uses the `Nuko Safe Storage` keychain entry. If an older build encrypted saved pairings with a different entry, pair those environments again after upgrading.
