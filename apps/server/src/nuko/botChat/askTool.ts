import {
  EnvironmentId,
  NUKO_BOT_QUESTION_MAX_CHARS,
  NUKO_BOT_QUESTION_OPTIONS_MAX,
  NukoBotQuestionId,
  NukoBotQuestionOption,
  NukoChatOutputFields,
  OrchestratorMcpFailure,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoGuardSendToUser } from "../botCompaction.ts";
import { nukoGuardBotAsk } from "../constitution/preAction.ts";
import { mcpFailure, requireBotCaller } from "../mcpHelpers.ts";
import { NukoAskSourceHolder, type NukoStoredAskSource } from "./askSource.ts";
import { NukoBotChat } from "./BotChatService.ts";

const AskOption = NukoBotQuestionOption.annotate({
  description: "label: a short choice, such as Yes, test it. detail: optional, one line on it.",
});

const Parameters = Schema.Struct({
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(NUKO_BOT_QUESTION_MAX_CHARS)).annotate({
    description: "One question with the plain context Julio needs to answer it.",
  }),
  options: Schema.Array(AskOption)
    .check(Schema.isMinLength(2), Schema.isMaxLength(NUKO_BOT_QUESTION_OPTIONS_MAX))
    .annotate({ description: "2 to 6 choices, most likely first." }),
  multiSelect: Schema.optional(Schema.Boolean).annotate({
    description:
      "true when more than one option can be right at once, such as which features to show or which files to keep; Julio ticks any number and presses Send. Leave it out for one decision.",
  }),
  source: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      environmentId: Schema.optional(EnvironmentId),
    }),
  ).annotate({
    description:
      "When you bring a worker's pending question (t3_pending_request) to Julio: its threadId, requestId, and environmentId when it is on another machine. Use the worker's option labels. His answer goes to the worker, an answer in the worker's thread closes the card, and a second card for it, from any Bot, is refused.",
  }),
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotAsk = Tool.make("t3_bot_ask", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Ask Julio a decision that is his as a question card in your chat, from any turn, including one a watch update or routine started. He taps one of your 2 to 6 options, or ticks several when you set multiSelect, or types his own answer, now or later; several cards can be open at once, and each stays open until he answers. His answer reaches you as his own message quoting the question. The card is the question: do not repeat it in your reply or with send_to_user, and do not wait for the answer.",
  parameters: Parameters,
  success: Schema.Struct({ next: Schema.String, ...NukoChatOutputFields }),
})
  .annotate(Tool.Title, "Ask Julio a question")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = mcpFailure;

export const nukoBotAskAction = Effect.fn("Nuko.botAsk")(function* (input: typeof Parameters.Type) {
  const { callerId } = yield* requireBotCaller("Only a Bot asks Julio with a question card.");
  // A pre-compaction flush turn posts no card, as it sends no message; a dream's wake only lists it.
  const { suppressUrgent: listOnly } = yield* nukoGuardSendToUser;
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return yield* failure("This server cannot show question cards.");
  const options = input.options.map((option) => ({
    label: option.label.trim(),
    ...(option.detail === undefined || option.detail.trim() === ""
      ? {}
      : { detail: option.detail.trim() }),
  }));
  if (options.some((option) => option.label === "")) {
    return yield* failure("Give every option a label.");
  }
  const labels = new Set(options.map((option) => option.label.toLowerCase()));
  if (labels.size !== options.length) return yield* failure("Give each option its own label.");
  yield* nukoGuardBotAsk({ botThreadId: callerId, question: input.question, options });
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let source: NukoStoredAskSource | undefined;
  if (input.source !== undefined) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const port = (yield* NukoAskSourceHolder).port;
    if (port === undefined) return yield* failure("This server cannot read worker questions.");
    const target = {
      environmentId: input.source.environmentId ?? scope.environmentId,
      threadId: input.source.threadId,
      requestId: input.source.requestId,
    };
    const read = yield* port
      .read(callerId, target, true)
      .pipe(
        Effect.mapError(() =>
          failure("Could not reach the worker's machine to read that question. Try again."),
        ),
      );
    if (read.kind === "settled") {
      return {
        next: "That worker question is no longer pending: it was answered or closed. Do not ask Julio about it.",
      };
    }
    source = { ...target, title: read.title, questions: read.questions };
  }
  // The card draws at this turn's tool result; the turn is stored so a lost result is noticed.
  const shell = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const { questionId, drawn, relayedBy, card } = yield* chat.value
    .ask({
      botThreadId: callerId,
      question: input.question,
      options,
      ...(input.multiSelect === true ? { multiSelect: true } : {}),
      runId: shell?.activeRunId ?? null,
      listOnly,
      ...(source === undefined ? {} : { source }),
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  if (relayedBy !== undefined) {
    const owner = yield* threads
      .getThreadShell(relayedBy.botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const name = owner?.title ?? "another Bot";
    return {
      next: relayedBy.answered
        ? relayedBy.botThreadId === callerId
          ? `Julio already answered this worker question on your card (questionId ${questionId}); his answer reaches you as his message. Do not ask it again.`
          : `Julio already answered this worker question on ${name}'s card. Do not ask it again.`
        : `This worker question is already with Julio on ${name}'s card (questionId ${questionId}); his answer goes to the worker from there. Do not ask it again or another way.`,
    };
  }
  if (drawn) {
    return {
      next: "That question is already open on a card in your chat; Julio's answer arrives as his message. Do not ask it again.",
    };
  }
  // A card asked before draws as it was stored: Julio's tap is read against those options.
  const shown = card ?? { question: input.question, options, multiSelect: input.multiSelect };
  return {
    nukoChat: {
      kind: "question" as const,
      questionId,
      question: shown.question,
      options: shown.options,
      ...(shown.multiSelect === true ? { multiSelect: true } : {}),
    },
    next: "Julio sees the card in your chat; his answer arrives as his message. Do not repeat the question.",
  };
});

export const nukoBotAskHandler = McpToolAccess.actsAsCaller(nukoBotAskAction);

const CloseParameters = Schema.Struct({
  questionId: NukoBotQuestionId.annotate({
    description:
      "The open card's questionId, from t3_bot_ask or openQuestions in t3_bot_memory_read.",
  }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(300)).annotate({
    description:
      "Short reason the card is no longer open, such as that Julio answered in chat or the question no longer applies.",
  }),
});

/** Listed to Bots only, like t3_bot_ask and t3_bot_open_work_close. */
export const NukoBotQuestionClose = Tool.make("t3_bot_question_close", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Close one of your open question cards with a short reason when Julio answered it in plain chat or the question no longer applies. Julio decides; never use this to make a decision for him.",
  parameters: CloseParameters,
  success: Schema.Struct({ closed: Schema.Boolean, next: Schema.String }),
})
  .annotate(Tool.Title, "Close a question card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotQuestionCloseAction = Effect.fn("Nuko.botQuestionClose")(function* (
  input: typeof CloseParameters.Type,
) {
  const { callerId } = yield* requireBotCaller("Only a Bot closes its own question cards.");
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return yield* failure("This server cannot manage question cards.");
  const { closed, question } = yield* chat.value
    .closeQuestion({
      botThreadId: callerId,
      questionId: input.questionId,
      reason: input.reason,
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  if (closed) {
    return { closed: true, next: "Closed the question card." };
  }
  return {
    closed: false,
    next:
      question.closed !== undefined
        ? "That question card is already closed."
        : "Julio already answered that question card.",
  };
});

export const nukoBotQuestionCloseHandler = McpToolAccess.actsAsCaller(nukoBotQuestionCloseAction);
