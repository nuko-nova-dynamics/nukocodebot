import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import { setNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  nukoQuestionOptions,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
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

type Item = NukoNeedsYouItem<EnvironmentThreadShell>;

export function nukoDecidesInPlace(item: Item): boolean {
  return item.kind === "approval" || (item.kind === "question" && item.questionId !== undefined);
}

export function nukoApprovalRequestOf(
  item: Item,
): { readonly thread: ScopedThreadRef; readonly requestId: RuntimeRequestId } | null {
  if (item.kind !== "approval") return null;
  const waiting = item.worker ?? item.bot;
  const requestId =
    item.approval?.requestId ?? item.requestId ?? waiting.source.pendingRuntimeRequest?.id;
  return requestId === undefined
    ? null
    : {
        thread: item.approval?.thread ?? scopeThreadRef(waiting.environmentId, waiting.id),
        requestId,
      };
}

function Loading() {
  const gt = useGT();
  return <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>;
}

function ApprovalDecision(props: {
  readonly request: NonNullable<ReturnType<typeof nukoApprovalRequestOf>>;
}) {
  const { thread, requestId } = props.request;
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const approval = requests?.approvals.find((candidate) => candidate.requestId === requestId);
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canOperate =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) && connected;
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const botRef = useNukoWorkerBot(thread);
  const answering = useRef(false);
  const [responding, setResponding] = useState(false);
  if (approval === undefined) return <Loading />;
  const answer = async (_requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (answering.current) return;
    answering.current = true;
    setResponding(true);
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

export function NukoDecision(props: { readonly item: Item; readonly onOpen: () => void }) {
  const gt = useGT();
  const { item } = props;
  const request = nukoApprovalRequestOf(item);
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
      <Button
        size="compact"
        tone="text"
        label={item.worker === null ? gt`Open chat` : gt`Open thread`}
        onPress={props.onOpen}
      />
    </View>
  );
}
