import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotTurn } from "@t3tools/contracts/nuko/botTurnNote";
import {
  type OrchestrationV2LinkedSender,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface AnswerSender {
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly nukoBotTurn: NukoBotTurn;
  readonly annotateAnswers?: boolean;
}

export const AnswerSender = Context.Service<AnswerSender>("Nuko/BotQuestionAnswerSender");

export const nukoQuestionAnswerContext = (
  answers: ProviderUserInputAnswers | undefined,
  driver: string | undefined,
) =>
  Effect.serviceOption(AnswerSender).pipe(
    Effect.map((source) => {
      const origin = source._tag === "None" ? undefined : source.value;
      const sender =
        origin === undefined
          ? undefined
          : {
              ...(origin.senderThreadId === undefined
                ? {}
                : { senderThreadId: origin.senderThreadId }),
              ...(origin.linkedSender === undefined ? {} : { linkedSender: origin.linkedSender }),
              nukoBotTurn: origin.nukoBotTurn,
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
            };
      return {
        sender,
        message: (text: string) => (sender === undefined ? {} : { text, ...sender }),
        live:
          sender === undefined ||
          answers === undefined ||
          origin?.annotateAnswers === false ||
          !nukoAnswerAllowsText(driver)
            ? answers
            : annotateAnswer(answers, sender),
      };
    }),
  );

export const nukoAnswerAllowsText = (driver: string | undefined) =>
  driver === "codex" || driver === "claudeAgent";

function annotateAnswer(
  answers: ProviderUserInputAnswers,
  sender: Parameters<typeof withMessageSenderNote>[0],
) {
  for (const [id, answer] of Object.entries(answers)) {
    if (typeof answer === "string" && answer.trim() !== "") {
      return { ...answers, [id]: withMessageSenderNote(sender, "Answer: " + answer) };
    }
    if (Array.isArray(answer) && typeof answer[0] === "string") {
      return {
        ...answers,
        [id]: [withMessageSenderNote(sender, "Answer: " + answer[0]), ...answer.slice(1)],
      };
    }
  }
  return answers;
}
