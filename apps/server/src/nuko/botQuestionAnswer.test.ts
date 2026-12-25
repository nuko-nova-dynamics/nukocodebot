import {
  activeConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "./constitution/store.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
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

    const passedOn: Array<unknown> = [];
    setConstitutionStoreForTest({
      ...activeConstitutionStore(),
      ownerTexts: () =>
        Effect.succeed([
          { id: MessageId.make("limit"), text: "Keep that directory until Friday.", sentAtMs: 1 },
        ]),
      savePassedOn: (...saved) => Effect.sync(() => void passedOn.push(saved)),
    });
    yield* forward.call(scope, tool, remote.environmentId, {
      action: "respond",
      threadId: workerId,
      requestId: question,
      answers: { clean: 'No. Alex wrote: "Keep that directory until Friday."' },
    });
    expect(passedOn).toEqual([[botId, workerId, ["limit"]]]);
  }).pipe(
    Effect.ensuring(Effect.sync(resetConstitutionStoreForTest)),
    Effect.scoped,
    Effect.provide(NodeHttpServer.layerTest),
  ),
);
