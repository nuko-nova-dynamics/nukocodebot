# Outside agents over T3 Connect

A Nuko host can serve its MCP endpoint at a public HTTPS address through upstream's T3 Connect tunnel, so cloud clients such as ChatGPT or claude.ai connectors can reach it, not only clients on the tailnet. T3 Connect is upstream's hosted service: a Cloudflare tunnel managed by their relay at `relay.t3.codes`, with sign-in through their Clerk account. It stays off until you turn it on per host, as [SPEC.md](./SPEC.md) requires.

Stock T3 Code clients signed in to the same T3 Connect account add every environment the account lists (upstream PR #49797). A Nuko host adds 1,000,000 to the orchestration protocol version in its answer to the relay's health check, so those clients treat it as incompatible and do not add it while it answers that check. A stock client that added the host before this change keeps it until you remove it there in **Settings → Environments**. A removed environment is not added again on that device until it signs out of T3 Connect.

The tunnel forwards every route on the host's loopback origin, `/mcp` and its OAuth routes included. Access through it uses the same OAuth sign-in as any outside agent: a client without a token gets `401`, and signing in needs your approval with a pairing code or a browser already signed in on that address.

## Turn it on

Every host reads `~/.nuko/service.env` when its service starts. The commands below are for Linux and macOS hosts.

1. Add upstream's public T3 Connect settings to `~/.nuko/service.env`. They are the values upstream ships in its published `t3` build; none is a secret.

   ```sh
   T3CODE_RELAY_URL=https://relay.t3.codes
   T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_Y2xlcmsudDMuY29kZXMk
   T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=hzxSgY2cH10sDU2r
   ```

2. Link the host to your T3 Connect account. The CLI needs the same settings, so run it with the service environment loaded:

   ```sh
   nuko-cli() {
     (source ~/.nuko/maintenance/runtime.sh && nuko_load_service_env && cd ~/.nuko/current &&
       "$(nuko_node "$PWD")" apps/server/dist/bin.mjs "$@" --base-dir ~/.nuko)
   }
   nuko-cli connect link --headless
   ```

   `--headless` prints a sign-in link and code you can open on any device. Without it, the browser sign-in opens `T3CODE_HOSTED_APP_URL`, which defaults to the local app and cannot complete a T3 Connect sign-in.

3. Restart the server so it starts the tunnel: `systemctl --user restart nuko.service` on Linux, or `launchctl kickstart -k gui/$(id -u)/com.nukonova.nuko.server` on macOS. The restart interrupts work running on that host.

4. Read the tunnel address:

   ```sh
   nuko-cli connect status
   ```

   Once the tunnel is reachable, the output includes `MCP URL for outside agents: https://<tunnel-host>/mcp`.

## Add it to a client

```sh
claude mcp add --transport http nuko https://<tunnel-host>/mcp
claude mcp login nuko
```

For Codex, use `codex mcp add nuko --url https://<tunnel-host>/mcp` and `codex mcp login nuko`. For ChatGPT or a claude.ai connector, add a custom MCP server with that URL and OAuth authentication, and let the client register itself: in Claude, under **OAuth client**, choose **Register automatically**; in ChatGPT, choose dynamic client registration. Nuko accepts only client IDs it issued at registration, so Claude's default, **Use Claude's published identity**, cannot sign in.

The sign-in opens the host's own approval page on the tunnel address. Approve it with a one-time pairing code from `nuko-cli auth pairing create`. Setting `T3CODE_HOSTED_APP_URL=https://app.t3.codes` sends approvals to upstream's hosted app instead; Nuko has not been tested with it.

## Turn it off

`nuko-cli connect unlink` stops the tunnel and keeps the account sign-in; `nuko-cli connect logout` also clears it. Remove the three lines from `service.env` to hide the Connect commands again. Revoke an outside agent's sign-in with `nuko-cli auth session list`, then `nuko-cli auth session revoke <session-id>`.
