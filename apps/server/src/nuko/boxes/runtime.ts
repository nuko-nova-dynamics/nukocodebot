import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkCreateInput, PeerLinkError } from "@t3tools/contracts/peerLink";
import type * as Tool from "effect/ai/Tool";
import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type { BoxController, BoxDelegateRequest, BoxPlace } from "./controller.ts";

/** What box tools and launch hooks reach, set by the boxes layer at start. */
export interface BoxRuntime {
  readonly controller: BoxController;
  readonly sql: SqlClient.SqlClient;
  readonly environmentId: EnvironmentId;
  readonly linksEnabled: Effect.Effect<boolean>;
  readonly projectRoot: (
    projectId: ProjectId,
  ) => Effect.Effect<{ readonly root: string; readonly title: string } | null>;
  /** The caller's project and, when it works in one, its worktree. */
  readonly callerThread: (threadId: string) => Effect.Effect<{
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  } | null>;
  /** The parent of a delegated child thread, or null. */
  readonly parentOf: (threadId: string) => Effect.Effect<string | null>;
  /** Whether any thread here has a turn running. */
  readonly anyTurnRunning: Effect.Effect<boolean>;
  readonly wake: (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly text: string;
    readonly outcome: "completed" | "failed";
  }) => Effect.Effect<void>;
  /** Starts a delegated task on its ready box and tells its thread. */
  /** True when the task was recorded on the parent; false when the parent was told to start it there. */
  readonly deliver: (request: BoxDelegateRequest, place: BoxPlace) => Effect.Effect<boolean>;
  readonly link: (input: PeerLinkCreateInput) => Effect.Effect<unknown, PeerLinkError>;
  readonly unlink: (environmentId: EnvironmentId) => Effect.Effect<unknown, PeerLinkError>;
  /** Whether this server still holds a link to the environment. */
  readonly isLinked: (environmentId: EnvironmentId) => Effect.Effect<boolean, PeerLinkError>;
  /** A T3 tool on a linked environment as this server, with full access; its answer undecoded. */
  readonly callLinked: (
    environmentId: EnvironmentId,
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  /**
   * When a task delegated from a thread here reached completed, failed or cancelled, as ISO;
   * null while it runs or when its record cannot be read.
   */
  readonly taskEndedAt: (threadId: string, taskId: string) => Effect.Effect<string | null>;
  /** Calls a T3 tool on a linked environment as this server, with full access. */
  readonly callAsServer: <T extends Tool.Any>(
    environmentId: EnvironmentId,
    tool: T,
    params: Tool.Parameters<T>,
  ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
  readonly fork: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  /** A request id: stable for a retried call (its `clientRequestId`), else fresh. */
  readonly requestIdFor: (
    requestNamespace: string,
    clientRequestId: string | undefined,
  ) => Effect.Effect<string>;
  /** Scopes of box requests made since this server started, for delivering them as asked. */
  readonly requestScopes: Map<string, McpThreadInvocationScope>;
}

let current: BoxRuntime | undefined;

export const boxRuntime = () => current;

export const setBoxRuntime = (runtime: BoxRuntime | undefined) => {
  current = runtime;
};
