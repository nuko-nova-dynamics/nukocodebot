import {
  CommandId,
  nukoIsBot,
  MessageId,
  NukoBotChatError,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type NukoQuestionAnswerInput,
  type ThreadId,
} from "@t3tools/contracts";
import { nukoOptionLetter } from "@t3tools/shared/nuko/chatCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NukoBotChat } from "./BotChatService.ts";

/** Starts the id of the message that carries Julio's answer to a question card. */
const NUKO_QUESTION_ANSWER_MESSAGE_PREFIX = "nuko-question-answer:";

const quote = (text: string) =>
  text
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

/**
 * Julio's message to the Bot. Everything the Bot wrote (the question and the option he picked) is
 * quoted, so none of it reads as his words; only the option's letter or what he typed is his.
 */
export function nukoQuestionAnswerText(
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
): string {
  if ("text" in answer) return `${quote(question)}\n\n${answer.text.trim()}`;
  const letter = nukoOptionLetter(answer.option);
  const label = options[answer.option]?.label ?? "";
  return `${quote(question)}\n>\n${quote(`${letter}. ${label}`)}\n\n${letter}`;
}

/** Writes how many of the Bot's cards wait for Julio onto its config, for his Needs you list. */
export const nukoSyncOpenQuestions = Effect.fn("Nuko.syncOpenQuestions")(
  function* (botThreadId: ThreadId) {
    const chat = yield* NukoBotChat;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const summary = yield* chat.openSummary(botThreadId);
    const shell = yield* threads.getThreadShell(botThreadId);
    const saved = nukoIsBot(shell) ? shell.botConfig.questionsOpen : undefined;
    if (saved?.count === summary?.count && saved?.since === summary?.since) return;
    const at = DateTime.toEpochMillis(yield* DateTime.now);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-questions-open:${botThreadId}:${at}:${summary?.count ?? 0}`),
      threadId: botThreadId,
      nukoBotChain: { questionsOpen: summary },
    });
  },
  Effect.ignoreCause({ log: true }),
);

/**
 * Hands Julio's answer to the Bot as his own message from the app he used, so the Bot's rules
 * treat it like anything he types, then marks the card answered. A second answer, from another
 * device or a retry, changes nothing. The message id is fixed per card, so a send repeated after a
 * restart is the same command and reaches the Bot once.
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
  const id = CommandId.make(`${NUKO_QUESTION_ANSWER_MESSAGE_PREFIX}${input.questionId}`);
  const { accepted } = yield* chat.answer({
    threadId: input.threadId,
    questionId: input.questionId,
    answer: input.answer,
    // Read from the thread, not the receipt check, which reads a lookup error as "not sent".
    delivered: threads
      .getThreadRecords(input.threadId, ["messages"], { messageIds: [MessageId.make(id)] })
      .pipe(
        Effect.map(({ messages }) => messages.length > 0),
        Effect.mapError(
          () =>
            new NukoBotChatError({ message: "Could not check your earlier answer. Try again." }),
        ),
      ),
    deliver: (question, answer) =>
      threads
        .sendToThread({
          projectId: bot.projectId,
          commandId: id,
          messageId: MessageId.make(id),
          threadId: input.threadId,
          text: nukoQuestionAnswerText(question.question, question.options, answer),
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: input.client === "ios" || input.client === "android" ? "mobile" : "web",
        })
        .pipe(
          Effect.mapError(
            () =>
              new NukoBotChatError({ message: "Your answer could not reach the Bot. Try again." }),
          ),
        ),
  });
  // Also after a refused answer: a restart may have kept the count from being written.
  yield* nukoSyncOpenQuestions(input.threadId);
  const question = yield* chat.questionState(input.questionId);
  if (question === null) return yield* new NukoBotChatError({ message: "That question is gone." });
  return { accepted, question };
});

let repaired = false;

/**
 * Once per server run, when the first client connects: rewrites each Bot's open question count, so
 * a restart between storing a card and writing its count cannot leave Needs you without it.
 */
export const nukoRepairOpenQuestions = Effect.fn("Nuko.repairOpenQuestions")(
  function* () {
    if (repaired) return;
    repaired = true;
    const chat = yield* NukoBotChat;
    const bots = yield* chat.botsWithQuestions;
    yield* Effect.forEach(bots, nukoSyncOpenQuestions, { discard: true });
  },
  Effect.ignoreCause({ log: true }),
);
