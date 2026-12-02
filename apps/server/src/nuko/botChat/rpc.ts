import {
  NUKO_BOT_CHAT_WS_METHODS,
  NukoBotChatError,
  type NukoBotChatStateInput,
  type NukoBotSecretAddInput,
  type NukoBotToolsInspectInput,
  type NukoBotWorkerToolsInput,
  type NukoBotToolTryAgainInput,
  type NukoMessageSeenInput,
  type NukoMemoryUndoInput,
  type NukoOpenWorkDismissInput,
  type NukoProposalDecideInput,
  type NukoSidebarLayout,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { BotService } from "../../bots/BotService.ts";
import { NukoBotToolsService } from "../botTools/tag.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { NukoBotChat } from "./BotChatService.ts";

/** The WebSocket handlers for a Bot's chat cards. */
export const nukoBotChatRpcHandlers = Effect.fn("NukoBotChat.rpcHandlers")(function* (
  session: AuthenticatedSession,
) {
  // Optional, so servers and tests built without it still serve every other RPC.
  const service = yield* Effect.serviceOption(NukoBotChat);
  const openWork = yield* Effect.serviceOption(OpenWork);
  const bots = yield* Effect.serviceOption(BotService);
  const botTools = yield* Effect.serviceOption(NukoBotToolsService);
  const unavailable = new NukoBotChatError({ message: "This server has no Bot chat cards." });
  return {
    [NUKO_BOT_CHAT_WS_METHODS.inspectTools]: (input: NukoBotToolsInspectInput) =>
      Option.isNone(botTools)
        ? Effect.fail(new NukoBotChatError({ message: "This server can't check Bot tools." }))
        : botTools.value.inspect({ threadId: input.threadId }),
    [NUKO_BOT_CHAT_WS_METHODS.workerTools]: (input: NukoBotWorkerToolsInput) =>
      Option.isNone(botTools) ? Effect.succeed({ workers: [] }) : botTools.value.workerTools(input),
    [NUKO_BOT_CHAT_WS_METHODS.addToolSecret]: (input: NukoBotSecretAddInput) =>
      Option.isNone(botTools)
        ? Effect.fail(new NukoBotChatError({ message: "This server can't save Bot secrets." }))
        : botTools.value.addSecret(input.threadId, input.name, input.value),
    [NUKO_BOT_CHAT_WS_METHODS.tryToolAgain]: (input: NukoBotToolTryAgainInput) =>
      Option.isNone(botTools)
        ? Effect.fail(new NukoBotChatError({ message: "This server can't check Bot tools." }))
        : botTools.value.tryAgain(input.threadId, input.name),
    [NUKO_BOT_CHAT_WS_METHODS.subscribe]: (input: NukoBotChatStateInput) =>
      Option.isNone(service) ? Stream.fail(unavailable) : service.value.subscribe(input.threadId),
    [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: (input: NukoProposalDecideInput) =>
      Option.isNone(service) ? Effect.fail(unavailable) : service.value.decide(input),
    [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: (input: NukoMemoryUndoInput) =>
      Option.isNone(service) ? Effect.fail(unavailable) : service.value.undo(input),
    [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: (input: NukoOpenWorkDismissInput) =>
      Option.isNone(openWork)
        ? Effect.fail(new NukoBotChatError({ message: "This server has no open work." }))
        : openWork.value
            .close({
              botThreadId: input.threadId,
              id: input.itemId,
              reason: "Dismissed by Julio.",
              by: "julio",
            })
            .pipe(Effect.map((closed) => ({ closed }))),
    [NUKO_BOT_CHAT_WS_METHODS.recordSeen]: (input: NukoMessageSeenInput) =>
      Option.isNone(service) || Option.isNone(bots)
        ? Effect.fail(unavailable)
        : bots.value
            .isBot(input.threadId)
            .pipe(
              Effect.flatMap((isBot) =>
                isBot
                  ? service.value.recordSeen(session.sessionId, input)
                  : Effect.fail(new NukoBotChatError({ message: "That thread is not a Bot." })),
              ),
            ),
    [NUKO_BOT_CHAT_WS_METHODS.sidebarLayout]: () =>
      Option.isNone(service) ? Stream.fail(unavailable) : service.value.sidebarLayout,
    [NUKO_BOT_CHAT_WS_METHODS.setSidebarLayout]: (input: NukoSidebarLayout) =>
      Option.isNone(service) ? Effect.fail(unavailable) : service.value.setSidebarLayout(input),
  } as const;
});
