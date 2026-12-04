import type {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface NukoLinkedBotReply {
  readonly botThreadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  /** Fixed per run and recipient, so a retried delivery is one message there. */
  readonly requestId: string;
}

/**
 * How a Bot's answer reaches a thread on a linked machine that asked it. The outbox worker that
 * delivers answers cannot depend on peer forwarding, which is built after it, so the linked-worker
 * layer sets `send` when it starts. Without it, answers to linked threads wait in the outbox.
 */
export const NukoLinkedBotReplyHolder = Context.Reference<{
  send?: (reply: NukoLinkedBotReply) => Effect.Effect<void, OrchestratorMcpFailure>;
  environmentId?: EnvironmentId;
}>("t3/nuko/NukoLinkedBotReply", { defaultValue: () => ({}) });
