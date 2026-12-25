import * as Effect from "effect/Effect";

import { nukoGuardSendToUser } from "../../../nuko/botCompaction.ts"; // nuko:
import { nukoGuardBotSendToUserMessage } from "../../../nuko/constitution/preAction.ts"; // nuko:
import { nukoGuardListOnlySend } from "../../../nuko/notifications/listOnlySend.ts"; // nuko:
import { nukoDeliverUrgentSend } from "../../../nuko/push/urgentSend.ts"; // nuko:
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const ACCEPTED = "Accepted for this thread. Display is not confirmed. Don't repeat it.";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    nukoGuardSendToUser.pipe(
      Effect.tap(() => nukoGuardBotSendToUserMessage(input.message)), // nuko:
      Effect.tap(() =>
        input.listOnly === true ? nukoGuardListOnlySend(input.message) : Effect.void,
      ), // nuko:
      Effect.flatMap(
        Effect.fnUntraced(function* ({ suppressUrgent, failedNight }) {
          if (input.urgent !== true || suppressUrgent) {
            return {
              sentMessage: input.message,
              message: ACCEPTED,
              ...(input.listOnly === true ? { listOnly: true as const } : {}), // nuko:
            };
          }
          // nuko: an urgent send is delivered now, so the Bot learns whether it reached the phone.
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadId = scope.thread?.threadId;
          const delivered =
            threadId === undefined
              ? { pushed: false, message: ACCEPTED }
              : yield* nukoDeliverUrgentSend({
                  threadId,
                  runId: scope.nukoCallerRun?.id,
                  message: input.message,
                  failedNight,
                }).pipe(
                  Effect.catchCause(() =>
                    Effect.succeed({
                      pushed: false,
                      message:
                        "Accepted for this thread. Phone alert: could not be sent now; Nuko keeps retrying.",
                    }),
                  ),
                );
          return {
            sentMessage: input.message,
            message: `${delivered.message} Don't repeat it.`,
            urgent: true as const,
            ...(delivered.pushed ? { pushed: true as const } : {}),
          };
        }),
      ),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
