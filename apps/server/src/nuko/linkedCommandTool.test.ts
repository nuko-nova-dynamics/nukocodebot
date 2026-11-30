import { it as effectIt } from "@effect/vitest";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SqlClient from "effect/sql/SqlClient";
import { EnvironmentId, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it, vi } from "vite-plus/test";

import * as BotService from "../bots/BotService.ts";
import * as Mcp from "../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { LINKED_COMMAND, linkedBotCallRefusal } from "./linkedCommandAuthorization.ts";
import { nukoBotRunHandler, nukoPeerRunHandler } from "./linkedCommandTool.ts";
import { NukoLoginPathCache } from "./loginPath.ts";

const home = EnvironmentId.make("home");
const bot = ThreadId.make("bot-1");
const client = {
  sessionId: "link",
  label: "Home",
  linked: true,
  peerEnvironmentId: home,
  access: "full-access",
  senderThread: { environmentId: home, threadId: bot, title: "Bot", nukoBotTurnNote: "Bot call" },
} as const;
const scope: Mcp.McpInvocationScope = {
  client,
  thread: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "link",
  environmentId: EnvironmentId.make("destination"),
};

describe("linked command authorization", () => {
  it("accepts a forwarded Bot on an existing full-access link", () => {
    expect(linkedBotCallRefusal(scope, LINKED_COMMAND)).toBeUndefined();
  });

  it("checks the access of the authenticated link", () => {
    expect(
      linkedBotCallRefusal({ ...scope, client: { ...client, access: "auto" } }, LINKED_COMMAND),
    ).toContain("full-access");
  });

  it("requires the home server's Bot provenance", () => {
    expect(
      linkedBotCallRefusal(
        {
          ...scope,
          client: { ...client, senderThread: undefined },
        },
        LINKED_COMMAND,
      ),
    ).toContain("forwarded Bot");
  });

  it("requires full access under the Bot's ceiling and the receiving policy", () => {
    const narrowed = {
      ...client,
      narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
    } as const;
    expect(linkedBotCallRefusal({ ...scope, client: narrowed }, LINKED_COMMAND)).toContain(
      "Start a worker",
    );
    expect(
      linkedBotCallRefusal({ ...scope, runtimeModeCeiling: "auto" }, LINKED_COMMAND),
    ).toContain("Start a worker");
  });
});

effectIt.effect(
  "tells the Bot what to do when the peer lacks the command tool",
  Effect.fnUntraced(function* () {
    const error = yield* nukoBotRunHandler({
      command: "pwd",
      environmentId: scope.environmentId,
    }).pipe(
      Effect.provideService(Mcp.McpInvocationContext, {
        ...scope,
        client: undefined,
        thread: {
          threadId: bot,
          providerSessionId: "fixture",
          providerInstanceId: "fixture" as never,
          bot: true,
        },
      }),
      Effect.provideService(
        BotService.BotService,
        BotService.BotService.of({
          isBot: () => Effect.succeed(true),
        } as never),
      ),
      Effect.provideService(
        PeerForwarding,
        PeerForwarding.of({
          call: () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Tool 't3_bot_linked_run' not found",
              }),
            ),
        } as never),
      ),
      Effect.provide(Layer.mock(ThreadManagementService)({})),
      Effect.flip,
    );
    expect(error.message).toContain("did not offer Bot commands");
  }),
);

const started = vi.hoisted(() => [] as Array<NodeJS.ProcessEnv>);
vi.mock(import("./linkedCommandProcess.ts"), async (original) => ({
  ...(await original()),
  runLinkedCommand: (_command, _cwd, _timeout, environment) => {
    started.push(environment);
    return Promise.resolve({
      exitCode: 7,
      timedOut: false,
      stdout: "done",
      stderr: "",
      outputCharacters: 4,
    });
  },
}));

effectIt.layer(Sqlite.layer({ filename: ":memory:" }))("linked command audit", (it) => {
  it.effect("records origin, cwd and exit code with a secret value masked", () =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const result = yield* nukoPeerRunHandler({
        command: "echo api_key=abcdef123456",
        cwd: "/work",
      }).pipe(
        Effect.provideService(Mcp.McpInvocationContext, scope),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin", NUKO_KEY: "x" }),
        Effect.provideService(NukoLoginPathCache, {
          value: { at: 0, path: "/opt/login/bin:/usr/bin" },
        }),
        Effect.provide(Path.layer),
      );
      expect(result.exitCode).toBe(7);
      // The process strips NUKO_* itself (scripts/nuko/acceptance/proof.ts proves it).
      expect(started.at(-1)).toEqual({ PATH: "/opt/login/bin:/usr/bin", NUKO_KEY: "x" });
      const rows = yield* db`
        SELECT home_environment_id, bot_thread_id, command, cwd, exit_code
        FROM nuko_linked_command_runs
      `;
      expect(rows).toEqual([
        {
          home_environment_id: "home",
          bot_thread_id: "bot-1",
          command: "echo [secret withheld]",
          cwd: "/work",
          exit_code: 7,
        },
      ]);
    }),
  );
});
