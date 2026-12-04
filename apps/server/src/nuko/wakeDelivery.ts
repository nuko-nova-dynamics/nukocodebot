import { CommandId, MessageId, nukoIsBot, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoClip } from "./botChat/clip.ts";

// Only truly permanent receipt/thread-state rejections (retrying the same commandId would only
// replay a rejected receipt or target a non-writable thread). Recoverable failures such as a
// temporarily disabled provider remain retryable.
const TERMINAL_WAKE_REJECTION_TAGS = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadMovedError",
]);

const isTerminalWakeError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof (error as { readonly _tag?: unknown })._tag === "string" &&
  TERMINAL_WAKE_REJECTION_TAGS.has((error as { readonly _tag: string })._tag);

export type WakeDeliveryOutcome = "sent" | "dropped" | "retry";

/**
 * Delivers one idempotent Bot wake message, distinguishing genuinely missing/archived Bots and
 * terminal dispatch rejections (`dropped`) from transient read/dispatch errors (`retry`).
 */
export const deliverNukoBotWake = Effect.fn("Nuko.deliverBotWake")(function* (input: {
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly botThreadId: ThreadId;
  readonly wakeId: string;
  readonly text: string;
  readonly summary: string;
  readonly outcome: "completed" | "failed";
  readonly checkExistingFirst?: boolean | undefined;
}): Effect.fn.Return<WakeDeliveryOutcome> {
  const messageId = MessageId.make(input.wakeId);

  if (input.checkExistingFirst === true) {
    const existing = yield* input.threads
      .getThreadRecords(input.botThreadId, ["messages"], { messageIds: [messageId] })
      .pipe(
        Effect.map((result) => ({ ok: true as const, found: result.messages.length > 0 })),
        Effect.catchCause(() => Effect.succeed({ ok: false as const, found: false })),
      );
    if (!existing.ok) return "retry";
    if (existing.found) return "sent";
  }

  const lookup = yield* input.projections.findThread(input.botThreadId).pipe(
    Effect.map((bot) => ({ ok: true as const, bot })),
    Effect.catchCause((cause) =>
      Effect.logWarning("Transient thread read failure while delivering Bot wake; will retry", {
        botThreadId: input.botThreadId,
        wakeId: input.wakeId,
        cause,
      }).pipe(Effect.as({ ok: false as const, bot: null })),
    ),
  );
  if (!lookup.ok) return "retry";
  const { bot } = lookup;
  if (bot === null || !nukoIsBot(bot) || bot.deletedAt !== null || bot.archivedAt !== null) {
    return "dropped";
  }

  let sendError: unknown = null;
  let sendFailed = false;
  yield* input.threads
    .sendToThread({
      projectId: bot.projectId,
      commandId: CommandId.make(input.wakeId),
      threadId: input.botThreadId,
      messageId,
      text: input.text,
      notification: {
        source: { kind: "system" },
        outcome: input.outcome,
        summary: nukoClip(input.summary, 200),
        detail: input.text,
      },
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    })
    .pipe(
      Effect.catchCause((cause) => {
        sendFailed = true;
        sendError = Cause.squash(cause);
        return Effect.logWarning("Bot wake sendToThread failed", {
          botThreadId: input.botThreadId,
          wakeId: input.wakeId,
          error: sendError,
        });
      }),
    );

  const readBack = yield* input.threads
    .getThreadRecords(input.botThreadId, ["messages"], { messageIds: [messageId] })
    .pipe(
      Effect.map((result) => ({ ok: true as const, found: result.messages.length > 0 })),
      Effect.catchCause(() => Effect.succeed({ ok: false as const, found: false })),
    );
  if (!readBack.ok) return "retry";
  if (readBack.found) return "sent";
  if (sendFailed && isTerminalWakeError(sendError)) return "dropped";
  return "retry";
});
