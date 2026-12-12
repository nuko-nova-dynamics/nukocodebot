// oxlint-disable t3code/no-mock-soup-in-tests -- Moved as-is from a Nuko test that predates the mock ban.
/**
 * Protected regression tests: an agent cannot answer a Claude plugin approval card for Julio.
 * See docs/nuko/regression-suite/approvals-behest-merge-gate.md.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import type { McpInvocationScope } from "../../../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import { ThreadToolkit } from "../../../mcp/toolkits/thread/tools.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../../../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../../../peer/PeerForwarding.ts";
import * as Forwarding from "../../../peer/PeerForwarding.ts";
import { PeerLinks } from "../../../peer/PeerLinks.ts";
import { PeerLinkRequests } from "../../../peer/PeerLinkRequests.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  servePeer,
} from "../../../peer/PeerLinks.testkit.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../../../scheduledTasks/ScheduledTaskService.ts";

// Regression for #449: https://github.com/nuko-nova-dynamics/nuko/pull/449
it.effect(
  "#449 a Claude plugin approval card stays Julio's: an agent's MCP answer is refused",
  () =>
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
