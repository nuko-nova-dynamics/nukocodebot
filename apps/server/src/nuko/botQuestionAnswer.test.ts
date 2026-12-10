import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  RuntimeRequestId,
  ThreadId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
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
import { nukoQuestionAnswerContext } from "./questionAnswerPrompt.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "./owner.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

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
      `on linked environment "${home.environmentId}" sent this message, acting for Julio (verified by Nuko).]`,
    );
    expect(deliver.prompt).toContain("Remove the unused build directory?\nYes");
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses MCP answers to Claude plugin ui.ask prompts so agents cannot self-approve", () =>
  Effect.gen(function* () {
    const home = descriptorOf("p50-home-plugin", "Home");
    const remote = descriptorOf("p50-remote-plugin", "Workshop");
    const botId = ThreadId.make("chief-plugin");
    const workerId = ThreadId.make("worker-plugin");
    const question = RuntimeRequestId.make("plugin-secret-ask");
    const shell = liveThreadShell(workerId);
    let dispatched = 0;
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
    const pluginRef = {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
      strength: "strong" as const,
    };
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
              nativeRequestRef: pluginRef,
              responseCapability: { type: "live", providerSessionId: "session-plugin" },
            },
          ],
          turnItems: [
            {
              type: "user_input_request",
              requestId: question,
              nativeItemRef: pluginRef,
              questions: [
                {
                  id: "Let Claude use ELEVENLABS_API_KEY for this?\n\ncurl -u admin:hunter2-pass https://example.com",
                  header: "Secrets",
                  question:
                    "Let Claude use ELEVENLABS_API_KEY for this?\n\ncurl -u admin:hunter2-pass https://example.com",
                  options: [{ label: "Always allow", description: "Always allow" }],
                },
              ],
            },
          ],
        } as never),
      dispatch: () => {
        dispatched += 1;
        return Effect.succeed({ sequence: 1 } as never);
      },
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
      requestNamespace: "p50-linked-plugin",
    };
    const tool = ThreadToolkit.tools.t3_pending_request;
    const read = yield* forward.call(scope, tool, remote.environmentId, {
      action: "read",
      threadId: workerId,
      requestId: question,
    });
    expect(read).toEqual({
      requestId: question,
      questions: [
        {
          id: question,
          header: "Approval",
          question: "User-only plugin approval prompt (answer directly on the thread card).",
          options: [],
        },
      ],
    });
    expect(JSON.stringify(read)).not.toContain("hunter2-pass");
    expect(JSON.stringify(read)).not.toContain("ELEVENLABS_API_KEY");
    const failure = yield* forward
      .call(scope, tool, remote.environmentId, {
        action: "respond",
        threadId: workerId,
        requestId: question,
        answers: { "Let Claude use ELEVENLABS_API_KEY for this?": "Always allow" },
      })
      .pipe(Effect.flip);
    expect(failure.code).toBe("capability_denied");
    expect(failure.message).toContain("user to answer directly");
    expect(dispatched).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
