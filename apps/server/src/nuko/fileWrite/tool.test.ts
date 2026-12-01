// @effect-diagnostics nodeBuiltinImport:off - Real files in a temporary home folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotService from "../../bots/BotService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Project from "../../project/ProjectService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { nukoBotFileWrite } from "./tool.ts";

const botId = ThreadId.make("bot-nico");
const home = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-file-write-")),
);
const secretsDir = NodePath.join(home, "custom-data", "secrets");
afterAll(() => NodeFS.rmSync(home, { recursive: true, force: true }));
const write = (relative: string, content: string | Uint8Array) => {
  const path = NodePath.join(home, relative);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
  return path;
};

const services = (
  forwarding?: PeerForwarding["Service"],
  runtimeMode: "auto" | "full-access" = "full-access",
  botConfig?: ThreadBotConfig,
) =>
  Layer.mergeAll(
    Layer.mock(BotService.BotService)({ isBot: (threadId) => Effect.succeed(threadId === botId) }),
    Layer.mock(ServerConfig.ServerConfig)({
      secretsDir,
      stateDir: NodePath.dirname(secretsDir),
    } as never),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          deletedAt: null,
          runtimeMode,
          interactionMode: "default",
          botConfig,
        } as never),
    }),
    Layer.mock(PeerLinks)({
      get: () => Effect.succeedSome({ label: "Workshop Mac" } as never),
    }),
    forwarding === undefined ? Layer.empty : Layer.succeed(PeerForwarding, forwarding),
  );

const bot = (threadId = botId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-home"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "file-write-test",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "provider-bot",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    bot: true,
  },
});

const run = (
  scope: McpInvocationContext.McpInvocationScope,
  input: Parameters<typeof nukoBotFileWrite>[0],
  forwarding?: PeerForwarding["Service"],
  runtimeMode?: "auto" | "full-access",
  botConfig?: ThreadBotConfig,
) =>
  nukoBotFileWrite(input).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provide(services(forwarding, runtimeMode, botConfig)),
  );

const refusal = (
  scope: McpInvocationContext.McpInvocationScope,
  input: Parameters<typeof nukoBotFileWrite>[0],
  forwarding?: PeerForwarding["Service"],
) => run(scope, input, forwarding).pipe(Effect.flip);

const replace = (path: string, replaceAll = false) =>
  run(bot(), { action: "replace", path, oldText: "old", newText: "new\nline\n", replaceAll });
const create = (path: string, overwrite = false) =>
  run(bot(), { action: "create", path, text: "created", overwrite });

it.layer(Sqlite.layerMemory)("Bot file changes", (it) => {
  it.effect("replaces once, preserves CRLF and mode, and records the previous content hash", () =>
    Effect.gen(function* () {
      const path = write("mode.txt", "old\r\n");
      NodeFS.chmodSync(path, 0o755);
      expect(yield* replace(path)).toEqual({
        path,
        action: "replace",
        replacements: 1,
        bytesBefore: 5,
        bytesAfter: 11,
      });
      expect(NodeFS.readFileSync(path, "utf8")).toBe("new\r\nline\r\n");
      expect(NodeFS.statSync(path).mode & 0o777).toBe(0o755);
      const db = yield* SqlClient.SqlClient;
      expect(yield* db`SELECT * FROM nuko_file_writes WHERE path = ${path}`).toMatchObject([
        {
          home_environment_id: "env-home",
          bot_thread_id: botId,
          action: "replace",
          bytes_before: 5,
          bytes_after: 11,
          previous_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      ]);
    }),
  );

  it.effect.each([
    ["absent", 0],
    ["old old", 2],
  ] as const)("refuses %s with %s matches", ([text, count]) =>
    Effect.gen(function* () {
      const path = write(`match-${count}.txt`, text);
      expect((yield* replace(path).pipe(Effect.flip)).message).toContain(
        count === 0 ? "occurs 0 times" : "occurs more than once",
      );
      expect(NodeFS.readFileSync(path, "utf8")).toBe(text);
    }),
  );

  it.effect("replaces every match and keeps a missing trailing newline", () =>
    Effect.gen(function* () {
      const path = write("all.txt", "old old");
      expect((yield* replace(path, true)).replacements).toBe(2);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("new\nline\n new\nline");
    }),
  );

  it.effect("creates missing parents and requires overwrite for an existing file", () =>
    Effect.gen(function* () {
      const path = NodePath.join(home, "new/deep/note.txt");
      expect((yield* create("~/new/deep/note.txt")).bytesBefore).toBe(0);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("created");
      const defaultMode = NodeFS.statSync(write("reference-mode.txt", "")).mode & 0o777;
      expect(NodeFS.statSync(path).mode & 0o777).toBe(defaultMode);
      expect((yield* create(path).pipe(Effect.flip)).message).toContain("already exists");
      write("new/deep/note.txt", "prior");
      expect((yield* create(path, true)).bytesBefore).toBe(5);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("created");
    }),
  );

  it.effect.each([
    "~/.EnV.local",
    "~/.SsH/config",
    "~/.GiT/config",
    "~/.NuKo/logs/a",
    "~/.T3/data",
    "~/.ZsHrC",
    "~/.bashrc",
    "~/.profile",
    "~/.zprofile",
    "~/.bash_profile",
    "~/Library/lAuNcHaGeNtS/test",
    "~/.config/SYSTEMD/user/task",
    "/EtC/hosts",
    "/var/spool/cron/crontabs/julio",
    "/private/var/at/tabs/julio",
    "~/.nuko/userdata/settings.json",
    "~/.nuko/scratch/x/.git/config",
    "~/.nuko/scratch/x/.env",
    "~/custom-data/log.txt",
  ])("refuses %s", (path) =>
    Effect.gen(function* () {
      expect((yield* create(path).pipe(Effect.flip)).message).toContain("File change refused");
    }),
  );

  it.effect.each([
    "Projects/site/app/api/cron/route.ts",
    ".nuko/scratch/x/report.md",
    ".t3/worktrees/p/w/src/index.ts",
  ])("writes to %s", (relative) =>
    Effect.gen(function* () {
      yield* create(`~/${relative}`);
      expect(NodeFS.readFileSync(NodePath.join(home, relative), "utf8")).toBe("created");
    }),
  );

  it.effect("refuses local writes when the Bot or administrator limits the mode", () =>
    Effect.gen(function* () {
      const input = { action: "create", path: "~/limited.txt", text: "created" } as const;
      const limitedScopes = [
        run(bot(), input, undefined, "auto"),
        run({ ...bot(), runtimeModeCeiling: "auto" }, input),
      ];
      for (const attempt of limitedScopes) {
        expect((yield* attempt.pipe(Effect.flip)).message).toContain(
          "Start a worker thread instead.",
        );
      }
      expect(NodeFS.existsSync(NodePath.join(home, "limited.txt"))).toBe(false);
    }),
  );

  // nuko: the Bot reads its home project, and workers change it.
  it.effect("refuses changes inside the Bot's home project and its tracked folders", () =>
    Effect.gen(function* () {
      const homed = {
        enabled: true,
        muteChildren: false,
        homeProject: {
          environmentId: EnvironmentId.make("env-home"),
          projectId: ProjectId.make("project:mwa"),
        },
      } as ThreadBotConfig;
      const projectRoot = write("mwa/README.md", "old");
      const tracked = write("client/app.ts", "old");
      const projects = Layer.mock(Project.ProjectService)({
        getById: () =>
          Effect.succeedSome({
            workspaceRoot: NodePath.dirname(projectRoot),
            trackedFolders: [{ name: "client", path: NodePath.dirname(tracked) }],
          } as never),
      });
      const attempt = (path: string) =>
        run(
          bot(),
          { action: "replace", path, oldText: "old", newText: "new" },
          undefined,
          "full-access",
          homed,
        ).pipe(Effect.provide(projects));
      for (const path of [projectRoot, tracked]) {
        expect((yield* attempt(path).pipe(Effect.flip)).message).toContain(
          "it is in your home project",
        );
        expect(NodeFS.readFileSync(path, "utf8")).toBe("old");
      }
      const outside = write("notes/todo.md", "old");
      yield* attempt(outside);
      expect(NodeFS.readFileSync(outside, "utf8")).toBe("new");
    }),
  );

  it.effect("refuses a protected ancestor reached through a symlink with missing descendants", () =>
    Effect.gen(function* () {
      const blocked = write(".GiT/placeholder", "");
      const alias = NodePath.join(home, "alias");
      NodeFS.symlinkSync(NodePath.dirname(blocked), alias, "dir");
      expect((yield* create("~/alias/new/file").pipe(Effect.flip)).message).toContain(
        "Git metadata",
      );
      expect(NodeFS.existsSync(NodePath.join(alias, "new"))).toBe(false);
    }),
  );

  it.effect("refuses a final symlink and binary overwrite", () =>
    Effect.gen(function* () {
      const binary = write("binary.txt", Uint8Array.of(0xff, 0x00));
      const link = NodePath.join(home, "link.txt");
      NodeFS.symlinkSync(binary, link);
      expect((yield* create(link, true).pipe(Effect.flip)).message).toContain("final symlink");
      expect((yield* create(binary, true).pipe(Effect.flip)).message).toContain("UTF-8");
    }),
  );

  it.effect("names the machine when an older peer has no write tool", () =>
    Effect.gen(function* () {
      const older = {
        call: () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Tool 't3_bot_file_write' not found",
            }),
          ),
      } as unknown as PeerForwarding["Service"];
      const error = yield* refusal(
        bot(),
        {
          path: "~/report.md",
          action: "create",
          text: "Ready.",
          environmentId: EnvironmentId.make("env-mac"),
        },
        older,
      );
      expect(error.message).toContain("Workshop Mac's Nuko is too old to write files");
    }),
  );
});
