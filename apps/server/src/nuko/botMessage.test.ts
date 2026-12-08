import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestratorMcpThreadSendInput,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotService from "../bots/BotService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { nukoMarkHandoff, nukoStampForwardedHandoffEnvironment } from "./botChat/handoff.ts";
import { nukoSendToBot } from "./botMessage.ts";

const home = EnvironmentId.make("env-hermes");
const mac = EnvironmentId.make("env-mac");
const nico = ThreadId.make("bot-nico");
const jwc = ThreadId.make("bot-jwc");
const film = ThreadId.make("thread-film");
const macNico = ThreadId.make("bot-nico-on-mac");

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: home,
  requestNamespace: "test",
  thread: {
    threadId: film,
    providerSessionId: "session-film",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

/** This machine's Bots, the linked machine's, and what each send reached. */
const run = (
  send: Parameters<typeof nukoSendToBot>[0],
  input: {
    readonly here: ReadonlyArray<{ readonly threadId: ThreadId; readonly name: string }>;
    readonly there?: ReadonlyArray<{ readonly threadId: ThreadId; readonly name: string }>;
  },
) => {
  const localSends: Array<OrchestratorMcpThreadSendInput> = [];
  const forwarded: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
  const provided = nukoSendToBot(send).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(BotService.BotService, {
      otherBots: () => Effect.succeed(input.here),
    } as never),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getDescriptor: Effect.succeed({ environmentId: home, label: "hermes-home" }),
    } as never),
    Effect.provideService(Threads.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) => Effect.succeed(liveThreadShell(threadId)),
    } as never),
    Effect.provideService(OrchestratorMcpService.OrchestratorMcpService, {
      sendToThread: (_scope: unknown, send: OrchestratorMcpThreadSendInput) =>
        Effect.sync(() => {
          localSends.push(send);
          return {
            threadId: send.threadId,
            messageId: "message-sent",
            runId: RunId.make("run-sent"),
            status: "running",
            delivery: "started",
          };
        }),
    } as never),
    Effect.provideService(PeerForwarding.PeerForwarding, {
      links: () =>
        Effect.succeed({
          environmentId: home,
          links: [{ environmentId: mac, label: "Julio's Mac", status: "ok" }],
          notListed: "",
        }),
      call: (
        _scope: unknown,
        tool: { readonly name: string },
        environmentId: EnvironmentId,
        params: unknown,
      ) =>
        Effect.sync(() => {
          forwarded.push({ tool: tool.name, environmentId, params });
          if (tool.name === "t3_bot_list")
            return {
              bots: (input.there ?? []).map((bot) => ({
                ...bot,
                environmentId: mac,
                machine: "mac",
              })),
            };
          return {
            threadId: (params as { threadId: ThreadId }).threadId,
            messageId: "message-there",
            runId: RunId.make("run-there"),
            status: "running",
            delivery: "started",
          };
        }),
    } as never),
  );
  return { provided, localSends, forwarded };
};

const message = "Can the GPU box render the launch film tonight?";

describe("t3_bot_message", () => {
  it.effect("sends a worker's message to a Bot that is not its own, by name", () => {
    const { provided, localSends, forwarded } = run(
      { bot: "@nico", message },
      {
        here: [
          { threadId: jwc, name: "JWC" },
          { threadId: nico, name: "Nico" },
        ],
      },
    );
    return Effect.gen(function* () {
      const sent = yield* provided;
      assert.deepStrictEqual(
        localSends.map((send) => [send.threadId, send.message, send.mode]),
        [[nico, message, "auto"]],
      );
      assert.deepStrictEqual(forwarded, []);
      assert.strictEqual(sent.bot, "Nico");
      assert.strictEqual(sent.environmentId, home);
    });
  });

  it.effect("reaches a Bot on a linked machine when this one has none by that name", () => {
    const { provided, localSends, forwarded } = run(
      { bot: "Nico", message },
      {
        here: [{ threadId: jwc, name: "JWC" }],
        there: [{ threadId: macNico, name: "Nico" }],
      },
    );
    return Effect.gen(function* () {
      const sent = yield* provided;
      assert.deepStrictEqual(localSends, []);
      assert.deepStrictEqual(
        forwarded.map(({ tool, environmentId }) => [tool, environmentId]),
        [
          ["t3_bot_list", mac],
          ["t3_thread_send", mac],
        ],
      );
      assert.deepInclude(forwarded[1]?.params as object, { threadId: macNico, message });
      assert.strictEqual(sent.environmentId, mac);
      assert.strictEqual(sent.bot, "Nico");
    });
  });

  it.effect(
    "stamps a handoff with the target environmentId for forwarded t3_thread_send from a linked Bot",
    () =>
      Effect.gen(function* () {
        const linkedScope: McpInvocationContext.McpInvocationScope = {
          environmentId: mac,
          requestNamespace: "test",
          thread: undefined,
          client: {
            sessionId: "peer-session",
            label: "hermes",
            access: "full-access",
            linked: true,
            senderThread: {
              environmentId: home,
              threadId: jwc,
              title: "JWC",
              nukoBot: {},
            },
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        };
        const marked = yield* nukoMarkHandoff({ message: "Check the live stream schedule." }, {
          threadId: macNico,
        } as { readonly threadId: ThreadId; readonly nukoChat?: never }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, linkedScope),
          Effect.provideService(
            Threads.ThreadManagementService,
            Threads.ThreadManagementService.of({
              getThreadShell: (threadId: ThreadId) =>
                Effect.succeed({
                  ...liveThreadShell(threadId),
                  title: "Nico",
                  botConfig: { enabled: true, muteChildren: true },
                }),
            } as never),
          ),
        );
        const stamped = nukoStampForwardedHandoffEnvironment(marked, mac);
        assert.deepStrictEqual(stamped.nukoChat, {
          kind: "handoff",
          threadId: macNico,
          environmentId: mac,
          name: "Nico",
          text: "Check the live stream schedule.",
        });
      }),
  );
});
