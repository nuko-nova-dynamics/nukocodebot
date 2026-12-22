import type { EnvironmentId, NukoBotQuestion } from "@t3tools/contracts";
import { nukoQuestionOptions } from "@t3tools/contracts";
import { nukoOptionLabel } from "@t3tools/client-runtime/nuko/home-brief";
import { nukoDraftCardView } from "@t3tools/shared/nuko/draftCard";
import { nukoQuestionCardView } from "@t3tools/shared/nuko/chatCards";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { useEnvironmentQuery } from "../../../state/query";
import type { BotIdentity } from "../../bots/useBotSenders";
import { botChatEnvironment } from "../botChat/botChatState";
import { NukoOwnBubble } from "./NukoOwnBubble";
import { NukoSaidLine } from "./NukoSaidLine";

function useAnswerText(question: NukoBotQuestion | undefined): string | null {
  const gt = useGT();
  if (question === undefined) return null;
  if (question.draft !== undefined) {
    const view = nukoDraftCardView(question, question.draft);
    return view.status === "sent"
      ? gt({ context: "the owner's reply to a Bot's draft" })`Send it`
      : view.status === "discarded"
        ? gt({ context: "the owner's reply to a Bot's draft" })`Discard it`
        : view.status === "answered"
          ? view.text
          : null;
  }
  const view = nukoQuestionCardView(question);
  if (view.status !== "answered") return null;
  const options = nukoQuestionOptions(question);
  const picked = view.picked.map((index) => nukoOptionLabel(options[index]?.label ?? "").text);
  return [picked.join(", "), view.text ?? ""].filter((part) => part.trim() !== "").join(". ");
}

export function NukoAnsweredQuestion(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotIdentity;
  readonly questionId: string;
  readonly fallback: ReactNode;
}) {
  const { bot, environmentId, questionId } = props;
  const question = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId, input: { threadId: bot.threadId } }),
  ).data?.questions?.find((entry) => entry.questionId === questionId);
  const answer = useAnswerText(question);
  if (question === undefined || answer === null || answer === "") return props.fallback;
  return (
    <View>
      <NukoSaidLine>{question.question}</NukoSaidLine>
      <NukoOwnBubble bot={bot} text={answer} />
    </View>
  );
}
