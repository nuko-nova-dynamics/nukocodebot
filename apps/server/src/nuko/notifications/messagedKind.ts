import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

/** Starts the id of the message that wakes the chief about a failed night. */
export const NUKO_MAINTENANCE_MESSAGE_PREFIX = "nuko-maintenance:";

/**
 * Marks a Bot's message as a failed-night report when the turn that sent it began with the
 * failed-night wake, so clients and the push relay can apply that setting instead of the
 * message one. It rides on the same command as `messagedAt`, so no client sees one without the
 * other.
 */
export const nukoMessagedKind = (
  startedBy: Pick<OrchestrationV2ConversationMessage, "id"> | undefined,
) => ({
  nukoBotChain: {
    messagedKind:
      startedBy?.id.startsWith(NUKO_MAINTENANCE_MESSAGE_PREFIX) === true
        ? ("failedNight" as const)
        : null,
  },
});
