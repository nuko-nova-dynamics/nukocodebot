import {
  NUKO_BOT_CHAT_WS_METHODS,
  NukoBotChatError,
  type NukoBotChatStateInput,
  type NukoListedOpenWorkDismissInput,
  type NukoDraftContactsInput,
  type NukoDraftMailboxesInput,
  type NukoMessageSeenInput,
  type NukoMemoryUndoInput,
  type NukoOpenWorkDismissInput,
  type NukoProposalDecideInput,
  type NukoQuestionAnswerInput,
  type NukoQuestionDismissInput,
  type NukoQuestionReplyInput,
  type NukoQuestionRetryInput,
  type NukoQuestionStateInput,
  type NukoSidebarLayout,
} from "@t3tools/contracts/nuko/botChat";
import type {
  NukoBotProjectToolsInput,
  NukoBotSecretAddInput,
  NukoBotToolsInspectInput,
  NukoBotToolsMachineInput,
  NukoBotToolsMachinesInput,
  NukoBotWorkerToolsInput,
  NukoBotToolTryAgainInput,
} from "@t3tools/contracts/nuko/botTools";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { BotService } from "../../bots/BotService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NukoOtherMachines } from "../botTools/otherMachines.ts";
import { NukoBotToolsService } from "../botTools/tag.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { nukoProposalsWaiting } from "./proposalsWaiting.ts";
import { NukoQuestionDelivery } from "./questions.ts";
import { nukoWaitingOnBots } from "./waitingOnBots.ts";
import { NukoDraftMail } from "../behest/draftMail.ts";
import { ownerWords } from "../owner.ts";

/** The other-machines service, which only the routes get, for each connection's handlers. */
export const captureNukoOtherMachines = Effect.serviceOption(NukoOtherMachines).pipe(
  Effect.map((service) =>
    Option.match(service, {
      onNone: () => Layer.empty,
      onSome: (machines) => Layer.succeed(NukoOtherMachines, machines),
    }),
  ),
);

/** The WebSocket handlers for a Bot's chat cards. */
export const nukoBotChatRpcHandlers = Effect.fn("NukoBotChat.rpcHandlers")(function* (
  session: AuthenticatedSession,
) {
  // Optional, so servers and tests built without it still serve every other RPC.
  const service = yield* Effect.serviceOption(NukoBotChat);
  const openWork = yield* Effect.serviceOption(OpenWork);
  const bots = yield* Effect.serviceOption(BotService);
  const botTools = yield* Effect.serviceOption(NukoBotToolsService);
  const otherMachines = yield* Effect.serviceOption(NukoOtherMachines);
  const questions = yield* Effect.serviceOption(NukoQuestionDelivery);
  const draftMail = yield* Effect.serviceOption(NukoDraftMail);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const unavailable = new NukoBotChatError({ message: "This server has no Bot chat cards." });
  const noMail = new NukoBotChatError({ message: "This server cannot send email through Behest." });
  /** The Bot's open email card that sends through Behest; its Bot's Behest answers the lookup. */
  const mailCard = (threadId: NukoDraftMailboxesInput["threadId"], questionId: string) =>
    Option.isNone(service) || Option.isNone(draftMail)
      ? Effect.fail(noMail)
      : service.value.delivery
          .find(questionId)
          .pipe(
            Effect.flatMap((stored) =>
              stored?.botThreadId === threadId && stored.draft?.mail !== undefined
                ? Effect.succeed(draftMail.value)
                : Effect.fail(new NukoBotChatError({ message: "That card has no email to send." })),
            ),
          );
  return {
    [NUKO_BOT_CHAT_WS_METHODS.inspectTools]: (input: NukoBotToolsInspectInput) =>
      Option.isNone(botTools)
        ? Effect.fail(new NukoBotChatError({ message: "This server can't check Bot tools." }))
        : botTools.value.inspect(input),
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
    // A server without it has no other machines to show, which older servers say the same way.
    [NUKO_BOT_CHAT_WS_METHODS.toolMachines]: (input: NukoBotToolsMachinesInput) =>
      Option.isNone(otherMachines)
        ? Effect.succeed({ machines: [] })
        : otherMachines.value.machines(input),
    [NUKO_BOT_CHAT_WS_METHODS.inspectToolsOn]: (input: NukoBotToolsMachineInput) =>
      Option.isNone(otherMachines)
        ? Effect.fail(new NukoBotChatError({ message: "This server can't check other machines." }))
        : otherMachines.value.inspect(input),
    [NUKO_BOT_CHAT_WS_METHODS.projectTools]: (input: NukoBotProjectToolsInput) =>
      Option.isNone(botTools)
        ? Effect.succeed({ skills: [], mcpServers: [] })
        : botTools.value.projectTools(input.projectId),
    [NUKO_BOT_CHAT_WS_METHODS.subscribe]: (input: NukoBotChatStateInput) =>
      Option.isNone(service) ? Stream.fail(unavailable) : service.value.subscribe(input.threadId),
    [NUKO_BOT_CHAT_WS_METHODS.decideProposal]: (input: NukoProposalDecideInput) =>
      Option.isNone(service) ? Effect.fail(unavailable) : service.value.decide(input),
    [NUKO_BOT_CHAT_WS_METHODS.answerQuestion]: (input: NukoQuestionAnswerInput) =>
      Option.isNone(questions) ? Effect.fail(unavailable) : questions.value.answer(input),
    [NUKO_BOT_CHAT_WS_METHODS.retryAnswer]: (input: NukoQuestionRetryInput) =>
      Option.isNone(questions) ? Effect.fail(unavailable) : questions.value.retry(input),
    [NUKO_BOT_CHAT_WS_METHODS.dismissQuestion]: (input: NukoQuestionDismissInput) =>
      Option.isNone(questions)
        ? Option.isNone(service)
          ? Effect.fail(unavailable)
          : service.value.dismissQuestion(input)
        : questions.value.dismiss(input),
    [NUKO_BOT_CHAT_WS_METHODS.replyToQuestion]: (input: NukoQuestionReplyInput) =>
      Option.isNone(questions) ? Effect.fail(unavailable) : questions.value.reply(input),
    [NUKO_BOT_CHAT_WS_METHODS.questionState]: (input: NukoQuestionStateInput) =>
      Option.isNone(service)
        ? Effect.fail(unavailable)
        : service.value.delivery
            .find(input.questionId)
            .pipe(
              Effect.flatMap((stored) =>
                stored?.botThreadId === input.threadId
                  ? service.value.questionState(input.questionId)
                  : Effect.succeed(null),
              ),
            ),
    [NUKO_BOT_CHAT_WS_METHODS.draftMailboxes]: (input: NukoDraftMailboxesInput) =>
      mailCard(input.threadId, input.questionId).pipe(
        Effect.flatMap((mail) => mail.mailboxes(input.threadId)),
      ),
    [NUKO_BOT_CHAT_WS_METHODS.draftContacts]: (input: NukoDraftContactsInput) =>
      mailCard(input.threadId, input.questionId).pipe(
        Effect.flatMap((mail) => mail.contacts(input.threadId, input.mailboxId, input.query)),
      ),
    [NUKO_BOT_CHAT_WS_METHODS.questionsWaiting]: () =>
      Option.isNone(service) ? Stream.fail(unavailable) : service.value.questionsWaiting,
    [NUKO_BOT_CHAT_WS_METHODS.proposalsWaiting]: () =>
      (Option.isNone(service) ? Stream.succeed([]) : service.value.proposalsWaiting).pipe(
        Stream.map(nukoProposalsWaiting),
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      ),
    [NUKO_BOT_CHAT_WS_METHODS.waitingOnBots]: (input: NukoBotChatStateInput) =>
      Option.isNone(sql) || Option.isNone(threads)
        ? Stream.fail(unavailable)
        : nukoWaitingOnBots(sql.value, threads.value.streamDomainEvents, input.threadId).pipe(
            Stream.mapError(
              () => new NukoBotChatError({ message: "Could not read whom the Bot waits for." }),
            ),
          ),
    [NUKO_BOT_CHAT_WS_METHODS.undoMemory]: (input: NukoMemoryUndoInput) =>
      Option.isNone(service) ? Effect.fail(unavailable) : service.value.undo(input),
    [NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork]: (input: NukoOpenWorkDismissInput) =>
      Option.isNone(openWork)
        ? Effect.fail(new NukoBotChatError({ message: "This server has no open work." }))
        : openWork.value
            .close({
              botThreadId: input.threadId,
              id: input.itemId,
              reason: `Dismissed by ${ownerWords().name}.`,
              by: "owner",
            })
            .pipe(Effect.map((closed) => ({ closed }))),
    [NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork]: (input: NukoListedOpenWorkDismissInput) =>
      Option.isNone(openWork)
        ? Effect.fail(new NukoBotChatError({ message: "This server has no open work." }))
        : openWork.value
            .dismissListed({ botThreadId: input.threadId, id: input.itemId, round: input.round })
            .pipe(Effect.map((status) => ({ status }))),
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
