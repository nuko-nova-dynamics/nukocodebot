import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotWatch } from "@t3tools/contracts/bots";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** An answer owed to a linked thread could not be saved, so the outbox tries the turn again. */
export class NukoLinkedReplyNotSavedError extends Schema.TaggedError<NukoLinkedReplyNotSavedError>()(
  "NukoLinkedReplyNotSavedError",
  { threadId: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `A Bot's answer for linked thread ${this.threadId} could not be saved.`;
  }
}

export interface NukoLinkedBotReply {
  readonly botThreadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  /** Fixed per run and recipient, so a retried delivery is one message there. */
  readonly requestId: string;
  readonly needsAnswer?: false | undefined;
}

/**
 * How a Bot's answer reaches a thread on a linked machine that asked it. The outbox worker that
 * delivers answers cannot depend on peer forwarding, which is built after it, so the linked-worker
 * layer sets `send` when it starts. Without it, answers to linked threads wait in the outbox.
 */
export const NukoLinkedBotReplyHolder = Context.Reference<{
  /** Saves the answer and starts delivery; it retries on its own and logs what never arrives. */
  send?: (reply: NukoLinkedBotReply) => Effect.Effect<void, NukoLinkedReplyNotSavedError>;
  /** Whether the thread is a worker this Bot launched on that machine. */
  ownsLinkedWorker?: (
    botThreadId: ThreadId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Effect.Effect<boolean>;
  environmentId?: EnvironmentId;
}>("t3/nuko/NukoLinkedBotReply", { defaultValue: () => ({}) });

/** The request namespace of an automatic answer, which carries no standing authority. */
export const NUKO_BOT_REPLY_NAMESPACE = "nuko-bot-reply:";

/**
 * Whether a Bot's watches make a linked thread its worker: one it launched or sent work to there.
 * A manual watch only follows a thread, so that thread still gets the Bot's answers.
 */
export const nukoOwnsLinkedWorker = (
  watches: ReadonlyArray<BotWatch>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
) =>
  watches.some(
    (watch) =>
      watch.reason === "launched" &&
      "threadId" in watch &&
      watch.threadId === threadId &&
      watch.environmentId === environmentId,
  );
