import type { EnvironmentId, NukoBotQuestion } from "@t3tools/contracts";
import { nukoAnswerReading } from "@t3tools/client-runtime/nuko/answer-reading";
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
  const reading = nukoAnswerReading(question);
  if (reading?.kind === "send")
    return gt({ context: "the owner's reply to a Bot's draft" })`Send it`;
  if (reading?.kind === "discard")
    return gt({ context: "the owner's reply to a Bot's draft" })`Discard it`;
  return reading?.text ?? null;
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
  if (question === undefined || answer === null) return props.fallback;
  return (
    <View>
      <NukoSaidLine>{question.question}</NukoSaidLine>
      <NukoOwnBubble bot={bot} text={answer} />
    </View>
  );
}
