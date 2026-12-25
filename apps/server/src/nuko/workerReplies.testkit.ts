/** Shared fixtures for workerReplies.test.ts and its moved regression tests. */
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpThreadRun } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

export const TS = "2026-12-09T22:14:02.096Z";

export const makeRun = (ordinal: number): OrchestratorMcpThreadRun => ({
  runId: RunId.make(`run-${ordinal}`),
  ordinal,
  status: "completed",
  providerInstanceId: ProviderInstanceId.make("claude_px"),
  model: "claude-opus-5-5",
  requestedAt: TS,
  startedAt: TS,
  completedAt: TS,
});

export const makeLinkedScope = (input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env:peer"),
  requestNamespace: "peer-read",
  thread: undefined,
  client: {
    sessionId: "session-1",
    label: "home-server",
    access: "full-access",
    linked: true,
    peerEnvironmentId: EnvironmentId.make(input.environmentId),
    senderThread: {
      environmentId: EnvironmentId.make(input.environmentId),
      threadId: ThreadId.make(input.threadId),
      title: input.title,
    },
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
