import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

const home = EnvironmentId.make("env-home-server");
const mac = EnvironmentId.make("env-mac");
const nico = ThreadId.make("bot-nico");
const acme = ThreadId.make("bot-acme");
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
    /** How this machine's t3_thread_send answers; by default it starts a turn. */
    readonly answer?: (
      send: OrchestratorMcpThreadSendInput,
    ) => Effect.Effect<{ readonly delivery: string }, OrchestratorMcpFailure>;
    readonly refusesSteer?: boolean;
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
      getDescriptor: Effect.succeed({ environmentId: home, label: "laptop" }),
    } as never),
    Effect.provideService(Threads.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) => Effect.succeed(liveThreadShell(threadId)),
    } as never),
    Effect.provideService(OrchestratorMcpService.OrchestratorMcpService, {
      sendToThread: (_scope: unknown, send: OrchestratorMcpThreadSendInput) =>
        Effect.suspend(() => {
          localSends.push(send);
          return (input.answer?.(send) ?? Effect.succeed({ delivery: "started" })).pipe(
            Effect.map((answer) => ({
              threadId: send.threadId,
              messageId: "message-sent",
              runId: RunId.make("run-sent"),
              status: "running",
              ...answer,
            })),
          );
        }),
    } as never),
    Effect.provideService(PeerForwarding.PeerForwarding, {
      links: () =>
        Effect.succeed({
          environmentId: home,
          links: [{ environmentId: mac, label: "Alex's Mac", status: "ok" }],
          notListed: "",
        }),
      call: (
        _scope: unknown,
        tool: { readonly name: string },
        environmentId: EnvironmentId,
        params: unknown,
      ) =>
        Effect.gen(function* () {
          forwarded.push({ tool: tool.name, environmentId, params });
          if (input.refusesSteer === true && (params as { mode?: string }).mode === "steer")
            return yield* new OrchestratorMcpFailure({
              code: "thread_not_sendable",
              message: `Thread ${macNico} has no running turn that can be steered.`,
            });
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
      { bot: "@nico", message, mode: "queue" },
      {
        here: [
          { threadId: acme, name: "Acme" },
          { threadId: nico, name: "Nico" },
        ],
      },
    );
    return Effect.gen(function* () {
      const sent = yield* provided;
      assert.deepStrictEqual(
        localSends.map((send) => [send.threadId, send.message, send.mode]),
        [[nico, message, "queue"]],
      );
      assert.deepStrictEqual(forwarded, []);
      assert.strictEqual(sent.bot, "Nico");
      assert.strictEqual(sent.environmentId, home);
    });
  });

  it.effect("reaches a Bot on a linked machine when this one has none by that name", () => {
    const { provided, localSends, forwarded } = run(
      { bot: "Nico", message, mode: "steer" },
      {
        here: [{ threadId: acme, name: "Acme" }],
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
            label: "home-server",
            access: "full-access",
            linked: true,
            senderThread: {
              environmentId: home,
              threadId: acme,
              title: "Acme",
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

  it.effect("steers a running Bot's turn when asked to", () => {
    const { provided, localSends } = run(
      { bot: "Nico", message: "Stop: the render target changed.", mode: "steer" },
      {
        here: [{ threadId: nico, name: "Nico" }],
        answer: (send) =>
          Effect.succeed({ delivery: send.mode === "steer" ? "steered" : "queued" }),
      },
    );
    return Effect.gen(function* () {
      const sent = yield* provided;
      assert.deepStrictEqual(
        localSends.map((send) => send.mode),
        ["steer"],
      );
      assert.strictEqual(sent.delivery, "steered");
    });
  });

  it.effect("starts a turn for an idle Bot on an older machine that refuses a steer", () => {
    const { provided, forwarded } = run(
      { bot: "Nico", message, mode: "steer", clientRequestId: "steer-1" },
      { here: [], there: [{ threadId: macNico, name: "Nico" }], refusesSteer: true },
    );
    return Effect.gen(function* () {
      const sent = yield* provided;
      assert.deepStrictEqual(
        forwarded.slice(1).map(({ params }) => {
          const { mode, clientRequestId } = params as OrchestratorMcpThreadSendInput;
          return [mode, clientRequestId];
        }),
        [
          ["steer", "steer-1"],
          ["queue", "steer-1"],
        ],
      );
      assert.strictEqual(sent.delivery, "started");
      assert.match(sent.happened ?? "", /started a turn/u);
    });
  });

  it.effect("sends nothing when a steer's ifLatestMessageId is no longer the latest", () => {
    const { provided, localSends } = run(
      { bot: "Nico", message, mode: "steer", ifLatestMessageId: "message-seen" },
      {
        here: [{ threadId: nico, name: "Nico" }],
        answer: () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "newer_message",
              message: "A newer message arrived: message-newer.",
            }),
          ),
      },
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(provided);
      assert.strictEqual(error.code, "newer_message");
      assert.deepStrictEqual(
        localSends.map((send) => [send.mode, send.ifLatestMessageId]),
        [["steer", "message-seen"]],
      );
    });
  });
});
