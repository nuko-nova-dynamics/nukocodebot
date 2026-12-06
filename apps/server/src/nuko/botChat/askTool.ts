import {
  NUKO_BOT_QUESTION_MAX_CHARS,
  NUKO_BOT_QUESTION_OPTIONS_MAX,
  NukoBotQuestionOption,
  NukoChatOutputFields,
  OrchestratorMcpFailure,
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

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const nukoBotAskAction = Effect.fn("Nuko.botAsk")(function* (input: typeof Parameters.Type) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot asks Julio with a question card.",
    });
  }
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
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // The card draws at this turn's tool result; the turn is stored so a lost result is noticed.
  const shell = yield* threads.getThreadShell(callerId).pipe(Effect.orElseSucceed(() => null));
  const { questionId, drawn } = yield* chat.value
    .ask({
      botThreadId: callerId,
      question: input.question,
      options,
      ...(input.multiSelect === true ? { multiSelect: true } : {}),
      runId: shell?.activeRunId ?? null,
      listOnly,
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  if (drawn) {
    return {
      next: "That question is already open on a card in your chat; Julio's answer arrives as his message. Do not ask it again.",
    };
  }
  return {
    nukoChat: {
      kind: "question" as const,
      questionId,
      question: input.question,
      options,
      ...(input.multiSelect === true ? { multiSelect: true } : {}),
    },
    next: "Julio sees the card in your chat; his answer arrives as his message. Do not repeat the question.",
  };
});

export const nukoBotAskHandler = McpToolAccess.actsAsCaller(nukoBotAskAction);
