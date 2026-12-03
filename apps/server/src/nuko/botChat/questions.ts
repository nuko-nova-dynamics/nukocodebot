import {
  CommandId,
  MessageId,
  NukoBotChatError,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type NukoQuestionAnswerInput,
} from "@t3tools/contracts";
import { nukoOptionLetter } from "@t3tools/shared/nuko/chatCards";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NukoBotChat } from "./BotChatService.ts";

/** Starts the id of the message that carries Julio's answer to a question card. */
const NUKO_QUESTION_ANSWER_MESSAGE_PREFIX = "nuko-question-answer:";

/**
 * Julio's message to the Bot: the question quoted line by line, so nothing the Bot wrote reads as
 * his words, then the option he tapped or what he typed.
 */
export function nukoQuestionAnswerText(
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
): string {
  const quoted = question
    .split(/\r\n|\r|\n/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
  const reply =
    "option" in answer
      ? `${nukoOptionLetter(answer.option)}. ${options[answer.option]?.label ?? ""}`.trimEnd()
      : answer.text.trim();
  return `${quoted}\n\n${reply}`;
}

/**
 * Records Julio's answer on the card and wakes the Bot with it as his own message from the app he
 * used, so the Bot's rules treat it like anything he types. A second answer, from another device
 * or a retry, changes nothing. When the message cannot be sent, the card opens again.
 */
export const nukoAnswerQuestion = Effect.fn("Nuko.answerQuestion")(function* (
  input: NukoQuestionAnswerInput,
) {
  const chat = yield* NukoBotChat;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const bot = yield* threads.getThreadShell(input.threadId).pipe(Effect.orElseSucceed(() => null));
  if (bot === null || bot.archivedAt != null || bot.deletedAt != null) {
    return yield* new NukoBotChatError({ message: "This Bot can no longer take answers." });
  }
  const { question, claimed } = yield* chat.claimAnswer(input);
  if (claimed) {
    const id = `${NUKO_QUESTION_ANSWER_MESSAGE_PREFIX}${question.questionId}`;
    yield* threads
      .sendToThread({
        projectId: bot.projectId,
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        threadId: input.threadId,
        text: nukoQuestionAnswerText(question.question, question.options, input.answer),
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: input.client === "ios" || input.client === "android" ? "mobile" : "web",
      })
      .pipe(
        Effect.tapError(() =>
          chat.reopenQuestion({ threadId: input.threadId, questionId: input.questionId }),
        ),
        Effect.mapError(
          () =>
            new NukoBotChatError({ message: "Your answer could not reach the Bot. Try again." }),
        ),
      );
  }
  const state = yield* chat.questionState(input.questionId);
  if (state === null) return yield* new NukoBotChatError({ message: "That question is gone." });
  return state;
});
