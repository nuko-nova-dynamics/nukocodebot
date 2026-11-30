// @effect-diagnostics nodeBuiltinImport:off - A fake login shell and tool in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as Mcp from "../mcp/McpInvocationContext.ts";
import { runLinkedCommand } from "./linkedCommandProcess.ts";
import { resolveLinkedCommandSecrets } from "./linkedCommandSecrets.ts";
import { nukoLoginPath } from "./loginPath.ts";
import { NukoDesktopProbe, nukoEnvironmentBotTools } from "./machineTools.ts";

const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-login-")));
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
const loginBin = NodePath.join(root, "login-bin");
NodeFS.mkdirSync(loginBin);
NodeFS.writeFileSync(NodePath.join(loginBin, "agent-browser"), "#!/bin/sh\necho found\n", {
  mode: 0o755,
});
// A login shell whose profile adds a folder to PATH, as Julio's does; the server never read it.
const shell = NodePath.join(root, "sh");
NodeFS.writeFileSync(
  shell,
  `#!/bin/sh\nPATH="${loginBin}:$PATH"; export PATH; exec /bin/sh -c "$2"\n`,
  { mode: 0o755 },
);
const environment = { HOME: root, SHELL: shell, PATH: "/usr/bin:/bin", NUKO_MEMORY_KEY: "x" };

const bot: Mcp.McpInvocationScope = {
  environmentId: EnvironmentId.make("home"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "login-path",
  client: undefined,
  thread: {
    threadId: ThreadId.make("bot-1"),
    providerSessionId: "provider",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    bot: true,
  },
};

const onThisMachine = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.HomeDirectory, root),
  );

// Real processes: the login shell and the command, so the wall clock (it.live) is theirs.
it.live("a command and the machine probe find a tool only the login shell's PATH has", () =>
  onThisMachine(
    Effect.gen(function* () {
      const path = yield* nukoLoginPath();
      expect(path.split(":")[0]).toBe(loginBin);
      const result = yield* Effect.promise((signal) =>
        runLinkedCommand(
          "agent-browser; env",
          root,
          10_000,
          { ...environment, PATH: path },
          signal,
        ),
      );
      expect(result.stdout).toMatch(/^found$/mu);
      expect(result.stdout).not.toMatch(/^NUKO_/mu);
      const probed = yield* nukoEnvironmentBotTools.pipe(
        Effect.provideService(Mcp.McpInvocationContext, bot),
        Effect.provideService(NukoDesktopProbe, {
          console: NodePath.join(root, "console"),
          runtimeDirectory: root,
          x11Directory: root,
          sessions: () => Promise.resolve([]),
        }),
      );
      expect(probed.botTools?.tools).toContainEqual({
        name: "agent-browser",
        path: NodePath.join(loginBin, "agent-browser"),
      });
    }),
  ),
);

// A stand-in for the 1Password CLI that answers only with the token and no other server variable.
NodeFS.writeFileSync(
  NodePath.join(loginBin, "op"),
  `#!/bin/sh
[ "$*" = "--cache=false read --no-newline op://Vault/Item/field" ] || exit 2
[ "$OP_SERVICE_ACCOUNT_TOKEN" = fixture-account ] && [ -z "$NUKO_MEMORY_KEY" ] || exit 3
printf '%s' 'login-path secret'
`,
  { mode: 0o755 },
);

it.live("1Password's op is found when only the login shell's PATH has it", () =>
  Effect.gen(function* () {
    const secrets = yield* resolveLinkedCommandSecrets({ DEMO_LOGIN: "op://Vault/Item/field" });
    expect(Redacted.value(secrets)).toEqual({ DEMO_LOGIN: "login-path secret" });
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      ...environment,
      OP_SERVICE_ACCOUNT_TOKEN: "fixture-account",
    }),
    Effect.provideService(HostProcess.Platform, "linux"),
  ),
);
