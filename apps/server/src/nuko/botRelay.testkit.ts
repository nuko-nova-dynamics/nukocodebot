/** Shared fixtures for botRelay.test.ts and its moved regression tests. */
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as BotService from "../bots/BotService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { nukoPeerBotRelayAction } from "./botRelay.ts";

export const home = EnvironmentId.make("env-home-server");

export const buildBox = EnvironmentId.make("env-build-box");

export const otherPeer = EnvironmentId.make("env-other-peer");

export const nicoId = ThreadId.make("bot-nico");

export const churchId = ThreadId.make("bot-church");

export const plainHomeThread = ThreadId.make("thread-plain-home");

export const workerId = ThreadId.make("thread-build-box-worker");

export const unwatchedWorkerId = ThreadId.make("thread-build-box-unwatched");

export const homeSession1 = "session-home-1";

export const homeSession2 = "session-home-2";

export const workerScope: McpInvocationContext.McpInvocationScope = {
  environmentId: buildBox,
  requestNamespace: "test-build-box-worker",
  thread: {
    threadId: workerId,
    providerSessionId: "session-worker",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

export const peerScope = (input: {
  readonly environmentId?: EnvironmentId;
  readonly peerEnvironmentId?: EnvironmentId;
  readonly sessionId?: string;
  readonly label?: string;
  readonly access?: "auto" | "full-access" | "read-only";
}): McpInvocationContext.McpInvocationScope => ({
  environmentId: input.environmentId ?? buildBox,
  requestNamespace: "test-peer-sync",
  thread: undefined,
  client: {
    sessionId: input.sessionId ?? homeSession1,
    label: input.label ?? "T3 Code · home-server",
    access: input.access ?? "full-access",
    linked: true,
    peerEnvironmentId: input.peerEnvironmentId ?? home,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

export const activeShell = (
  threadId: ThreadId,
  overrides: Partial<ReturnType<typeof liveThreadShell>> = {},
) => ({
  ...liveThreadShell(threadId),
  activeRunId: RunId.make("run-active"),
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  linkOrigin: {
    sessionId: homeSession1,
    label: "home-server",
    access: "full-access" as const,
    nukoBotThreadId: nicoId,
  },
  ...overrides,
});

const unusedPeerThreads = {
  getThreadShell: () => Effect.succeed(null),
  getThreadRecords: () => Effect.succeed({ runs: [], messages: [], turnItems: [] } as never),
  sendToThread: () => Effect.die("unexpected refusal send"),
};

export const runPeerRelay = (
  params: Parameters<typeof nukoPeerBotRelayAction>[0],
  scopeOverrides: Parameters<typeof peerScope>[0] = {},
  peerThreads: unknown = unusedPeerThreads,
) =>
  nukoPeerBotRelayAction(params).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, peerScope(scopeOverrides)),
    Effect.provideService(Threads.ThreadManagementService, peerThreads as never),
  );

export const provideBuildBox = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly scope?: McpInvocationContext.McpInvocationScope;
    readonly callerShell?: ReturnType<typeof liveThreadShell>;
    readonly outboundLinks?: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly bots: ReadonlyArray<{ readonly threadId: ThreadId; readonly name: string }>;
    }>;
    readonly forwarded?: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }>;
  } = {},
) => {
  const scope = options.scope ?? workerScope;
  const callerShell = options.callerShell ?? activeShell(workerId, { title: "Lead worker" });
  const outbound = options.outboundLinks ?? [];
  const forwarded = options.forwarded ?? [];
  return effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(BotService.BotService, {
      otherBots: () => Effect.succeed([]),
    } as never),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getDescriptor: Effect.succeed({ environmentId: buildBox, label: "build-box" }),
    } as never),
    Effect.provideService(Threads.ThreadManagementService, {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(threadId === callerShell.id ? callerShell : null),
      getThreadRecords: () => Effect.succeed({ runs: [], messages: [], turnItems: [] }),
    } as never),
    Effect.provideService(OrchestratorMcpService.OrchestratorMcpService, {
      sendToThread: () => Effect.die("unexpected local send on build-box"),
    } as never),
    Effect.provideService(PeerForwarding.PeerForwarding, {
      links: () =>
        Effect.succeed({
          environmentId: buildBox,
          links: outbound.map((link) => ({
            environmentId: link.environmentId,
            label: link.label,
            status: "reachable" as const,
            access: "full-access" as const,
            expiresAt: "2027-01-01T00:00:00.000Z",
            lastError: null,
          })),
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
          if (tool.name === "t3_bot_list") {
            const match = outbound.find((link) => link.environmentId === environmentId);
            return {
              bots: (match?.bots ?? []).map((bot) => ({
                ...bot,
                environmentId,
                machine: match?.label ?? environmentId,
              })),
            };
          }
          return {
            threadId: (params as { threadId: ThreadId }).threadId,
            messageId: "message-direct",
            runId: RunId.make("run-direct"),
            status: "running",
            delivery: "started",
          };
        }),
    } as never),
  );
};
