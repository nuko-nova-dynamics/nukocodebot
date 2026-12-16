import {
  type NukoBotTurn,
  type OrchestrationV2LinkedSender,
  type ThreadId,
  type ProviderUserInputAnswers,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface AnswerSender {
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly nukoBotTurn: NukoBotTurn;
}

export const AnswerSender = Context.Service<AnswerSender>("Nuko/BotQuestionAnswerSender");

export const nukoQuestionAnswerContext = (
  answers: ProviderUserInputAnswers | undefined,
  driver: string | undefined,
) =>
  Effect.serviceOption(AnswerSender).pipe(
    Effect.map((source) => {
      const sender =
        source._tag === "None"
          ? undefined
          : {
              ...source.value,
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
            };
      const fields =
        sender === undefined
          ? undefined
          : {
              nukoBotTurn: sender.nukoBotTurn,
              ...(sender.senderThreadId === undefined
                ? {}
                : { senderThreadId: sender.senderThreadId }),
              ...(sender.linkedSender === undefined ? {} : { linkedSender: sender.linkedSender }),
            };
      return {
        message: (text: string) => (sender === undefined ? {} : { text, ...sender }),
        live:
          sender === undefined || answers === undefined || !nukoAnswerAllowsText(driver)
            ? answers
            : annotateAnswer(answers, sender),
        ...(fields === undefined ? {} : { sender: fields }),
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
