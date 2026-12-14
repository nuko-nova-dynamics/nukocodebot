import * as Effect from "effect/Effect";

import { nukoGuardSendToUser } from "../../../nuko/botCompaction.ts"; // nuko:
import { nukoGuardBotSendToUserMessage } from "../../../nuko/constitution/preAction.ts"; // nuko:
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    nukoGuardSendToUser.pipe(
      Effect.tap(() => nukoGuardBotSendToUserMessage(input.message)), // nuko:
      Effect.map(({ suppressUrgent }) => ({
        sentMessage: input.message,
        message: "Accepted for this thread. Display is not confirmed. Don't repeat it.",
        ...(input.urgent === true && !suppressUrgent ? { urgent: true as const } : {}),
      })),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
