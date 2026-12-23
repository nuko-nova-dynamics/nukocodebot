import type { EnvironmentId, NukoBotQuestion, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  nukoAnswerReading,
  nukoChatTellsAnswer,
} from "@t3tools/client-runtime/nuko/answer-reading";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { Button } from "../../../components/ui/Button";
import { useEnvironmentQuery } from "../../../state/query";
import type { BotIdentity } from "../../bots/useBotSenders";
import { botChatEnvironment } from "../botChat/botChatState";
import { NukoDraftCard, NukoMailOutcome } from "../botChat/NukoDraftCard";
import { deskTakes, feedGivesWay } from "./askPlace";
import { NukoOwnBubble } from "./NukoOwnBubble";
import { useAnswersInChat } from "./useAnswersInChat";
import { useAskPlace } from "./useAskPlace";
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

function useQuestion(environmentId: EnvironmentId, threadId: ThreadId, questionId: string) {
  const input = { threadId };
  const listed = useEnvironmentQuery(botChatEnvironment.live({ environmentId, input })).data
    ?.questions;
  const recent = listed?.find((entry) => entry.questionId === questionId);
  const older = useEnvironmentQuery(
    listed !== undefined && recent === undefined
      ? botChatEnvironment.questionState({ environmentId, input: { ...input, questionId } })
      : null,
  ).data;
  return recent ?? older ?? undefined;
}

export function NukoAskedInFeed(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly questionId: string;
  readonly children: ReactNode;
}) {
  const chat = scopeThreadRef(props.environmentId, props.botThreadId);
  const place = useAskPlace(chat);
  const answersInChat = useAnswersInChat(chat);
  const question = useQuestion(props.environmentId, props.botThreadId, props.questionId);
  const waits = deskTakes(question);
  const replaced = question?.closed?.replaced === true;
  const told = replaced || (waits && nukoChatTellsAnswer(question, answersInChat));
  return feedGivesWay(place, { waits, told }) ? null : props.children;
}

export function NukoProposedInFeed(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly proposalId: string;
  readonly children: ReactNode;
}) {
  const place = useAskPlace(scopeThreadRef(props.environmentId, props.botThreadId));
  const input = { threadId: props.botThreadId };
  const proposal = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId: props.environmentId, input }),
  ).data?.proposals.find((entry) => entry.proposalId === props.proposalId);
  return feedGivesWay(place, { waits: proposal?.status === "open" }) ? null : props.children;
}

export function NukoAnswerOnItsWay(props: {
  readonly bot: Parameters<typeof NukoOwnBubble>[0]["bot"];
  readonly question: NukoBotQuestion;
}) {
  const answer = useAnswerText(props.question);
  return answer === null ? null : (
    <View>
      <NukoSaidLine>{props.question.question}</NukoSaidLine>
      <NukoMailOutcome question={props.question} />
      <NukoOwnBubble bot={props.bot} text={answer} />
    </View>
  );
}

export function NukoAnsweredQuestion(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotIdentity;
  readonly questionId: string;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const { bot, environmentId, questionId } = props;
  const question = useQuestion(environmentId, bot.threadId, questionId);
  const answer = useAnswerText(question);
  const [reading, setReading] = useState(false);
  const answersInChat = useAnswersInChat(scopeThreadRef(environmentId, bot.threadId));
  const sent = question?.mail?.state === "sent";
  if (question === undefined || answer === null) return props.fallback;
  if (!nukoChatTellsAnswer(question, answersInChat)) return null;
  return (
    <View>
      <NukoSaidLine>{question.question}</NukoSaidLine>
      <NukoMailOutcome question={question} />
      {question.draft === undefined ? null : (
        <View className="mb-2 items-start gap-2">
          <Button
            tone="text"
            label={
              reading
                ? gt({ context: "hide a Bot's draft that the owner sent or discarded" })`Hide it`
                : sent
                  ? gt({
                      context: "show the email or message that the owner approved",
                    })`Show what was sent`
                  : gt({
                      context: "show the draft that the owner discarded",
                    })`Show the draft`
            }
            onPress={() => setReading(!reading)}
          />
          {reading ? (
            <View className="w-full">
              <NukoDraftCard
                environmentId={environmentId}
                botThreadId={bot.threadId}
                questionId={questionId}
                question={question.question}
                draft={question.draft}
                wholeBody
              />
            </View>
          ) : null}
        </View>
      )}
      <NukoOwnBubble bot={bot} text={answer} />
    </View>
  );
}
