// oxlint-disable effecttsgo/node-builtin-import -- run the Bash entry point with isolated command fixtures.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { NUKO_APP_ID, NUKO_DEVELOPMENT_SCHEME } from "@t3tools/shared/nuko/identity";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const root = NodePath.resolve(import.meta.dirname, "..");
const helper = ".agents/skills/test-t3-mobile/scripts/pair-client.sh";
const pairing = "https://example.invalid/pair?fixture=one%2Btwo&next=a%20b#fixture";

it
  .skipIf(HostProcess.Platform.defaultValue() === "win32")
  .each(["ios", "android", "unparseable", "launcher-error"] as const)(
  "opens only the matching development app and never prints the pairing URL: %s",
  (mode) => {
    const platform = mode === "android" ? "android" : "ios";
    const target = [
      "--platform",
      platform,
      "--session",
      "test session",
      "--config",
      "two words.json",
    ];
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pair-client-"));
    try {
      const node = NodePath.join(temp, "node");
      const device = NodePath.join(temp, "inert launcher");
      const captured = NodePath.join(temp, "argv");
      NodeFS.writeFileSync(
        node,
        `#!/bin/sh
case "$1" in
  apps/server/src/bin.ts)
    if [ "$MODE" = unparseable ]; then echo "not a Pair URL"; else printf 'Pair URL: %s\\n' "$FIXTURE_URL"; fi ;;
  -|--input-type=module) exec "$REAL_NODE" "$@" ;;
  *) exit 55 ;;
esac\n`,
        { mode: 0o700 },
      );
      NodeFS.writeFileSync(
        device,
        `#!/bin/sh\nprintf '%s\\0' "$@" > "$CAPTURED"\nprintf '%s\\n' "$3"\nprintf '%s\\n' "$3" >&2\n[ "$MODE" != launcher-error ]\n`,
        { mode: 0o700 },
      );
      const result = NodeChildProcess.spawnSync(
        "bash",
        [helper, "1", temp, "http://example.invalid", device, ...target],
        {
          cwd: root,
          env: {
            PATH: `${temp}:${process.env.PATH}`,
            MODE: mode,
            CAPTURED: captured,
            FIXTURE_URL: pairing,
            REAL_NODE: process.execPath,
          },
          encoding: "utf8",
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(mode === "ios" || mode === "android" ? 0 : 1);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain("example.invalid/pair");
      expect(output).not.toContain(encodeURIComponent(pairing));
      if (mode === "unparseable") {
        expect(result.stderr).toContain("Could not parse");
        expect(() => NodeFS.readFileSync(captured)).toThrow();
        return;
      }
      const [open, app, uri, ...args] = NodeFS.readFileSync(captured, "utf8").split("\0");
      expect.soft([open, app, ...args]).toEqual(["open", `${NUKO_APP_ID}.dev`, ...target, ""]);
      expect(output).not.toContain(uri!);
      const link = new URL(uri!);
      expect([link.protocol, link.host, link.pathname]).toEqual([
        `${NUKO_DEVELOPMENT_SCHEME}:`,
        "connections",
        "/new",
      ]);
      expect([...link.searchParams]).toEqual([
        ["pairingUrl", pairing],
        ["autoConnect", "1"],
      ]);
      if (mode === "launcher-error") expect(result.stderr).toContain("could not open");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  },
);
