import { useAtomValue } from "@effect/atom-react";
import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import { setNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  nukoQuestionOptions,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useEnvironmentQuery } from "../../../state/query";
import { useEnvironmentScope, usePreparedConnection } from "../../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { setComposerDraftNukoAnswer } from "../../../state/use-composer-drafts";
import { PendingApprovalCard } from "../../threads/PendingApprovalCard";
import { NukoAlwaysAllowButton } from "../approvalRules/NukoApprovalRuleActions";
import { useNukoWorkerBot } from "../approvalRules/useNukoApprovalRules";
import { botChatEnvironment } from "../botChat/botChatState";
import { NukoQuestionCard } from "../botChat/NukoQuestionCard";
import { heldApproval, type HeldDecision, type HeldRequest } from "./heldDecision";

type Item = NukoNeedsYouItem<EnvironmentThreadShell>;

export function nukoDecidesInPlace(item: Item): boolean {
  return item.kind === "approval" || (item.kind === "question" && item.questionId !== undefined);
}

function Loading() {
  const gt = useGT();
  return <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>;
}

function ApprovalDecision(props: { readonly request: HeldRequest }) {
  const gt = useGT();
  const { thread, requestId } = props.request;
  const approval = heldApproval(
    props.request,
    useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread)),
  );
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canOperate =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) && connected;
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const botRef = useNukoWorkerBot(thread);
  const answering = useRef(false);
  const [responding, setResponding] = useState(false);
  const [failed, setFailed] = useState(false);
  if (approval === "loading") return <Loading />;
  if (approval === "gone")
    return (
      <Text className="px-4 py-3 text-sm text-foreground-muted">
        {responding
          ? gt({ context: "an approval request was answered" })`Answered`
          : gt`This item is no longer waiting for you.`}
      </Text>
    );
  const answer = async (_requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (answering.current) return;
    answering.current = true;
    setResponding(true);
    setFailed(false);
    void Haptics.selectionAsync();
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    void Haptics.notificationAsync(
      result._tag === "Success"
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (result._tag === "Success") return;
    answering.current = false;
    setResponding(false);
    setFailed(true);
  };
  return (
    <View className="gap-2">
      <PendingApprovalCard
        environmentId={thread.environmentId}
        canOperateThread={canOperate}
        approval={approval}
        respondingApprovalId={responding ? requestId : null}
        onRespond={answer}
      />
      {failed ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-4 text-sm text-danger-foreground"
        >
          {gt`Your answer did not go through. Try again, or open the thread.`}
        </Text>
      ) : null}
      <NukoAlwaysAllowButton
        botRef={botRef}
        worker={thread}
        approval={{
          requestId,
          requestKind: approval.requestKind,
          detail: approval.detail,
          live: approval.responseCapability === "live" && connected && !responding,
        }}
        className="w-full"
      />
    </View>
  );
}

function QuestionDecision(props: {
  readonly item: Item;
  readonly questionId: string;
  readonly onOpenChat: () => void;
}) {
  const { bot } = props.item;
  const chat = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId: bot.environmentId, input: { threadId: bot.id } }),
  ).data;
  const card = chat?.questions?.find((question) => question.questionId === props.questionId);
  if (card === undefined) return <Loading />;
  return (
    <NukoQuestionCard
      environmentId={bot.environmentId}
      botThreadId={bot.id}
      event={{
        kind: "question",
        questionId: card.questionId,
        question: card.question,
        options: nukoQuestionOptions(card),
        ...(card.multiSelect === true ? { multiSelect: true } : {}),
        ...(card.draft === undefined ? {} : { draft: card.draft }),
      }}
      wholeDraft
      onSomethingElse={() => {
        const key = scopedThreadKey(bot.environmentId, bot.id);
        setNukoAnswerChoice(key, { kind: "card", questionId: card.questionId });
        setComposerDraftNukoAnswer(key, {
          kind: "question",
          questionId: card.questionId,
          question: card.question,
          explicit: true,
        });
        props.onOpenChat();
      }}
    />
  );
}

export function NukoDecision(props: {
  readonly held: HeldDecision;
  readonly onOpen: () => void;
  readonly onShowNewer: (() => void) | null;
}) {
  const gt = useGT();
  const { item, request } = props.held;
  return (
    <View className="gap-1 px-4 pb-3">
      {request !== null ? (
        <ApprovalDecision key={request.requestId} request={request} />
      ) : item.questionId === undefined ? null : (
        <QuestionDecision
          key={item.questionId}
          item={item}
          questionId={item.questionId}
          onOpenChat={props.onOpen}
        />
      )}
      {props.onShowNewer === null ? null : (
        <Button
          size="compact"
          tone="secondary"
          fullWidth
          label={gt({
            context: "button: another request came in the same row; show it instead of this one",
          })`Show the newer one`}
          onPress={props.onShowNewer}
        />
      )}
      <Button
        size="compact"
        tone="text"
        label={item.worker === null ? gt`Open chat` : gt`Open thread`}
        onPress={props.onOpen}
      />
    </View>
  );
}
