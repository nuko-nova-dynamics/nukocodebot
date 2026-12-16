import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import * as Forwarding from "../peer/PeerForwarding.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "../peer/PeerLinks.testkit.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { nukoQuestionDispatch } from "./botQuestionAnswer.ts";
import { AnswerSender, nukoQuestionAnswerContext } from "./questionAnswerPrompt.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "./owner.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

it.effect("delivers an attested Bot answer through the linked MCP question route", () =>
  Effect.gen(function* () {
    const home = descriptorOf("p50-home", "Home");
    const remote = descriptorOf("p50-remote", "Workshop");
    const botId = ThreadId.make("chief");
    const workerId = ThreadId.make("worker");
    const question = RuntimeRequestId.make("cleanup");
    const shell = liveThreadShell(workerId);
    const deliver = {
      prompt: "",
      answers: undefined as unknown,
    };
    let sessionId = "";
    const workerShell = () => ({
      ...shell,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      linkOrigin: {
        sessionId,
        label: "Home",
        access: "full-access" as const,
        nukoBotThreadId: botId,
      },
    });
    const peerThreads = Layer.mock(ThreadManagementService)({
      getThreadShell: () => Effect.succeed(workerShell()),
      getProjectThreadRecords: () =>
        Effect.succeed({
          ...idleThreadProjection(workerShell()),
          runtimeRequests: [
            {
              kind: "user_input",
              status: "pending",
              id: question,
              responseCapability: { type: "message" },
            },
          ],
          turnItems: [
            {
              type: "user_input_request",
              requestId: question,
              questions: [
                {
                  id: "clean",
                  header: "Cleanup",
                  question: "Remove the unused build directory?",
                  options: [],
                },
              ],
            },
          ],
        } as never),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type !== "runtime-request.respond")
            return yield* Effect.die("expected a question response");
          deliver.answers = command.answers;
          const context = yield* nukoQuestionAnswerContext(command.answers, undefined);
          const text = "Remove the unused build directory?\nYes";
          const prompt = {
            text,
            createdBy: "user" as const,
            creationSource: "server" as const,
            ...context.message(text),
          };
          deliver.prompt = withMessageSenderNote(prompt, prompt.text);
          return { sequence: 12 } as never;
        }),
    });
    const peer = yield* servePeer(
      remote,
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(
          Layer.mergeAll(
            peerThreads,
            Layer.mock(ThreadSearch)({}),
            Layer.mock(ScheduledTaskService)({}),
            Layer.mock(PeerForwarding)({}),
            Layer.mock(PeerLinkRequests)({}),
            Layer.mock(PeerLinks)({}),
            Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          ),
        ),
      ),
    );
    const bot = {
      ...liveThreadShell(botId),
      botConfig: { enabled: true as const, muteChildren: false, actsForMe: true as const },
    };
    const here = yield* Forwarding.layer.pipe(
      Layer.provideMerge(layerLinkingEnvironment(home)),
      Layer.provide(
        Layer.mock(ThreadManagementService)({ getThreadShell: () => Effect.succeed(bot) }),
      ),
      Layer.build,
    );
    const links = Context.get(here, PeerLinks);
    const forward = Context.get(here, PeerForwarding);
    const pairing = yield* peer.auth.issuePairingCredential({
      access: "full-access",
      purpose: "peer-link",
    });
    yield* links.link({ url: peer.url, pairingCode: pairing.credential, access: "full-access" });
    sessionId = (yield* peer.linkedSessions)[0]!.sessionId;
    const scope: McpInvocationScope = {
      environmentId: home.environmentId,
      thread: {
        threadId: botId,
        bot: true,
        providerSessionId: "test",
        providerInstanceId: bot.providerInstanceId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
      requestNamespace: "p50-linked",
    };
    const tool = ThreadToolkit.tools.t3_pending_request;
    const read = yield* forward.call(scope, tool, remote.environmentId, {
      action: "read",
      threadId: workerId,
      requestId: question,
    });
    expect(read).toMatchObject({ requestId: question, questions: [{ id: "clean" }] });
    const result = yield* forward.call(scope, tool, remote.environmentId, {
      action: "respond",
      threadId: workerId,
      requestId: question,
      answers: { clean: "Yes" },
    });
    expect(result).toEqual({ sequence: 12 });
    expect(deliver.answers).toEqual({ clean: "Yes" });
    expect(deliver.prompt).toContain(
      `on linked environment "${home.environmentId}" sent this message, acting for Alex (verified by Nuko).]`,
    );
    expect(deliver.prompt).toContain("Remove the unused build directory?\nYes");
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "delivers an OpenCode-style live answer after its provenance and keeps the sender record",
  () =>
    Effect.gen(function* () {
      const home = EnvironmentId.make("env-home");
      const botId = ThreadId.make("chief");
      const workerId = ThreadId.make("worker");
      const question = RuntimeRequestId.make("cleanup-live");
      const shell = liveThreadShell(workerId);
      const request = {
        id: question,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: "session" },
      };
      const item = {
        type: "user_input_request",
        requestId: question,
        nativeItemRef: { driver: "opencode" },
        questions: [
          {
            id: "clean",
            header: "Cleanup",
            question: "Remove the unused build directory?",
            options: [],
          },
        ],
      };
      const order: Array<string> = [];
      const sent: Array<Record<string, unknown>> = [];
      const command = {
        type: "runtime-request.respond",
        commandId: CommandId.make("cmd-live"),
        threadId: workerId,
        requestId: question,
        answers: { clean: "Yes" },
        createdBy: "agent",
        creationSource: "mcp",
      };
      const threads = {
        dispatch: (dispatched: typeof command) =>
          Effect.sync(() => {
            order.push(dispatched.type);
            return { sequence: 7, replayed: false };
          }),
        sendToThread: (input: Record<string, unknown>) =>
          Effect.sync(() => {
            order.push("context");
            sent.push(input);
            return {
              run: { id: RunId.make("run-live") },
              delivery: input.mode === "steer" ? "steered" : "queued",
            };
          }),
        awaitActiveSteerDelivery: () =>
          Effect.sync(() => {
            order.push("await");
          }),
        getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
          Effect.succeed(
            fields.includes("providerSessions")
              ? {
                  providerSessions: [
                    {
                      id: "session",
                      capabilities: {
                        turns: {
                          supportsActiveSteering: true,
                          activeSteeringInterruptsTools: false,
                        },
                      },
                    },
                  ],
                }
              : fields.includes("turnItems")
                ? {
                    turnItems: [
                      {
                        type: "user_message",
                        messageId: MessageId.make("cmd-live:bot-context"),
                        runId: RunId.make("run-live"),
                        status: "completed",
                        startedAt: DateTime.makeUnsafe("2026-12-16T20:00:00.000Z"),
                        completedAt: DateTime.makeUnsafe("2026-12-16T20:00:01.000Z"),
                      },
                    ],
                  }
                : {
                    runtimeRequests: [request],
                    messages: [],
                    runs: [],
                    turnItems: [],
                    providerSessions: [],
                  },
          ),
        getThreadShell: () => Effect.succeed(shell),
      };
      const context = {
        threads,
        scope: {
          environmentId: home,
          thread: { threadId: botId },
          client: {
            linked: true,
            peerEnvironmentId: EnvironmentId.make("env-peer"),
            senderThread: {
              environmentId: EnvironmentId.make("env-peer"),
              threadId: botId,
              title: "Nico",
              nukoBot: {},
              nukoBotTurn: { bot: "Nico" },
            },
          },
        },
        caller: undefined,
        projection: { thread: shell },
        request,
        item,
      };
      const wrapped = yield* nukoQuestionDispatch(Effect.succeed(context as never));
      const result = yield* wrapped.threads.dispatch(command as never);
      expect(result).toEqual({ sequence: 7, replayed: false });
      expect(order).toEqual(["context", "await", "runtime-request.respond"]);
      expect(sent[0]).toMatchObject({
        threadId: workerId,
        mode: "steer",
        createdBy: "agent",
        creationSource: "server",
        nukoBotTurn: { bot: "Nico" },
      });
      expect(sent[0]?.text).toContain(
        `Context for the Bot's answer to question request ${question}.`,
      );

      const sender = {
        nukoBotTurn: { bot: "Nico", actsForMe: true as const },
        senderThreadId: botId,
      };
      const codex = yield* nukoQuestionAnswerContext({ clean: "Yes" }, "codex").pipe(
        Effect.provideService(AnswerSender, sender),
      );
      expect(codex.sender).toEqual({ nukoBotTurn: sender.nukoBotTurn, senderThreadId: botId });
      expect(codex.live).toMatchObject({ clean: expect.stringContaining("acting for") });
      const opencode = yield* nukoQuestionAnswerContext({ clean: "Yes" }, "opencode").pipe(
        Effect.provideService(AnswerSender, sender),
      );
      expect(opencode.live).toEqual({ clean: "Yes" });
      expect(opencode.sender).toEqual({ nukoBotTurn: sender.nukoBotTurn, senderThreadId: botId });
    }).pipe(Effect.scoped),
);

it.effect(
  "queues OpenCode-style live provenance without steering on a provider without active steering",
  () =>
    Effect.gen(function* () {
      const home = EnvironmentId.make("env-home");
      const botId = ThreadId.make("chief");
      const workerId = ThreadId.make("worker");
      const question = RuntimeRequestId.make("cleanup-acp");
      const shell = liveThreadShell(workerId);
      const request = {
        id: question,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: "session-acp" },
      };
      const item = {
        type: "user_input_request",
        requestId: question,
        nativeItemRef: { driver: "opencode" },
        questions: [
          {
            id: "clean",
            header: "Cleanup",
            question: "Remove the unused build directory?",
            options: [],
          },
        ],
      };
      const order: Array<string> = [];
      const sent: Array<Record<string, unknown>> = [];
      const command = {
        type: "runtime-request.respond",
        commandId: CommandId.make("cmd-acp"),
        threadId: workerId,
        requestId: question,
        answers: { clean: "Yes" },
        createdBy: "agent",
        creationSource: "mcp",
      };
      const threads = {
        dispatch: (dispatched: typeof command) =>
          Effect.sync(() => {
            order.push(dispatched.type);
            return { sequence: 9, replayed: false };
          }),
        sendToThread: (input: Record<string, unknown>) =>
          Effect.sync(() => {
            order.push("context");
            sent.push(input);
            return { run: { id: RunId.make("run-acp") }, delivery: "queued" };
          }),
        awaitActiveSteerDelivery: () =>
          Effect.sync(() => {
            order.push("await");
          }),
        getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
          Effect.succeed(
            fields.includes("providerSessions")
              ? {
                  providerSessions: [
                    {
                      id: "session-acp",
                      capabilities: {
                        turns: {
                          supportsActiveSteering: false,
                          supportsSteeringByInterruptRestart: true,
                        },
                      },
                    },
                  ],
                }
              : { runtimeRequests: [request], messages: [], runs: [], turnItems: [] },
          ),
        getThreadShell: () => Effect.succeed(shell),
      };
      const wrapped = yield* nukoQuestionDispatch(
        Effect.succeed({
          threads,
          scope: {
            environmentId: home,
            thread: { threadId: botId },
            client: {
              linked: true,
              peerEnvironmentId: EnvironmentId.make("env-peer"),
              senderThread: {
                environmentId: EnvironmentId.make("env-peer"),
                threadId: botId,
                title: "Nico",
                nukoBot: {},
                nukoBotTurn: { bot: "Nico" },
              },
            },
          },
          caller: undefined,
          projection: { thread: shell },
          request,
          item,
        } as never),
      );
      const result = yield* wrapped.threads.dispatch(command as never);
      expect(result).toEqual({ sequence: 9, replayed: false });
      expect(order).toEqual(["context", "runtime-request.respond"]);
      expect(sent[0]).toMatchObject({ threadId: workerId, mode: "queue" });
    }).pipe(Effect.scoped),
);

it.effect("falls back to queued provenance when the OpenCode steer is not confirmed", () =>
  Effect.gen(function* () {
    const home = EnvironmentId.make("env-home");
    const botId = ThreadId.make("chief");
    const workerId = ThreadId.make("worker");
    const question = RuntimeRequestId.make("cleanup-unconfirmed");
    const shell = liveThreadShell(workerId);
    const request = {
      id: question,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: "session" },
    };
    const item = {
      type: "user_input_request",
      requestId: question,
      nativeItemRef: { driver: "opencode" },
      questions: [
        {
          id: "clean",
          header: "Cleanup",
          question: "Remove the unused build directory?",
          options: [],
        },
      ],
    };
    const order: Array<string> = [];
    const sent: Array<Record<string, unknown>> = [];
    const command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("cmd-unconfirmed"),
      threadId: workerId,
      requestId: question,
      answers: { clean: "Yes" },
      createdBy: "agent",
      creationSource: "mcp",
    };
    const threads = {
      dispatch: (dispatched: typeof command) =>
        Effect.sync(() => {
          order.push(dispatched.type);
          return { sequence: 8, replayed: false };
        }),
      sendToThread: (input: Record<string, unknown>) =>
        Effect.sync(() => {
          order.push("context");
          sent.push(input);
          return {
            run: { id: RunId.make("run-unconfirmed") },
            delivery: input.mode === "steer" ? "steered" : "queued",
          };
        }),
      awaitActiveSteerDelivery: () =>
        Effect.sync(() => {
          order.push("await");
        }),
      getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
        Effect.succeed(
          fields.includes("providerSessions")
            ? {
                providerSessions: [
                  {
                    id: "session",
                    capabilities: {
                      turns: {
                        supportsActiveSteering: true,
                        activeSteeringInterruptsTools: false,
                      },
                    },
                  },
                ],
              }
            : fields.includes("turnItems")
              ? {
                  turnItems: [
                    {
                      type: "user_message",
                      messageId: MessageId.make("cmd-unconfirmed:bot-context"),
                      runId: RunId.make("run-unconfirmed"),
                      status: "cancelled",
                      startedAt: DateTime.makeUnsafe("2026-12-16T20:00:00.000Z"),
                      completedAt: null,
                    },
                  ],
                }
              : {
                  runtimeRequests: [request],
                  messages: [],
                  runs: [],
                  turnItems: [],
                  providerSessions: [],
                },
        ),
      getThreadShell: () => Effect.succeed(shell),
    };
    const wrapped = yield* nukoQuestionDispatch(
      Effect.succeed({
        threads,
        scope: {
          environmentId: home,
          thread: { threadId: botId },
          client: {
            linked: true,
            peerEnvironmentId: EnvironmentId.make("env-peer"),
            senderThread: {
              environmentId: EnvironmentId.make("env-peer"),
              threadId: botId,
              title: "Nico",
              nukoBot: {},
              nukoBotTurn: { bot: "Nico" },
            },
          },
        },
        caller: undefined,
        projection: { thread: shell },
        request,
        item,
      } as never),
    );
    const result = yield* wrapped.threads.dispatch(command as never);
    expect(result).toEqual({ sequence: 8, replayed: false });
    expect(order).toEqual(["context", "await", "context", "runtime-request.respond"]);
    expect(sent.map((input) => input.mode)).toEqual(["steer", "queue"]);
  }).pipe(Effect.scoped),
);

it.effect("skips provenance for an already resolved stored question request", () =>
  Effect.gen(function* () {
    const home = EnvironmentId.make("env-home");
    const botId = ThreadId.make("chief");
    const workerId = ThreadId.make("worker");
    const question = RuntimeRequestId.make("cleanup-done");
    const shell = liveThreadShell(workerId);
    const request = {
      id: question,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: "session" },
    };
    const item = {
      type: "user_input_request",
      requestId: question,
      nativeItemRef: { driver: "opencode" },
      questions: [
        {
          id: "clean",
          header: "Cleanup",
          question: "Remove the unused build directory?",
          options: [],
        },
      ],
    };
    let sends = 0;
    let dispatches = 0;
    const command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("cmd-done"),
      threadId: workerId,
      requestId: question,
      answers: { clean: "Yes" },
      createdBy: "agent",
      creationSource: "mcp",
    };
    const threads = {
      dispatch: () =>
        Effect.sync(() => {
          dispatches++;
          return { sequence: 11, replayed: false };
        }),
      sendToThread: () =>
        Effect.sync(() => {
          sends++;
          return {};
        }),
      awaitActiveSteerDelivery: () => Effect.void,
      getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
        Effect.succeed(
          fields.includes("providerSessions")
            ? { providerSessions: [] }
            : {
                runtimeRequests: [{ ...request, status: "resolved" }],
                messages: [],
                runs: [],
                turnItems: [],
              },
        ),
      getThreadShell: () => Effect.succeed(shell),
    };
    const wrapped = yield* nukoQuestionDispatch(
      Effect.succeed({
        threads,
        scope: {
          environmentId: home,
          thread: { threadId: botId },
          client: {
            linked: true,
            peerEnvironmentId: EnvironmentId.make("env-peer"),
            senderThread: {
              environmentId: EnvironmentId.make("env-peer"),
              threadId: botId,
              title: "Nico",
              nukoBot: {},
              nukoBotTurn: { bot: "Nico" },
            },
          },
        },
        caller: undefined,
        projection: { thread: shell },
        request,
        item,
      } as never),
    );
    const result = yield* wrapped.threads.dispatch(command as never);
    expect(result).toEqual({ sequence: 11, replayed: false });
    expect(sends).toBe(0);
    expect(dispatches).toBe(1);
  }).pipe(Effect.scoped),
);
