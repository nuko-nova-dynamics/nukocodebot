import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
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
import { type ReactNode, useRef, useState } from "react";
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
import { NukoProposalCard } from "../botChat/NukoBotActionRow";
import { NukoQuestionCard } from "../botChat/NukoQuestionCard";

type Item = Omit<DeskItem<EnvironmentThreadShell>, "kind"> & {
  readonly kind: NukoNeedsYouItem<EnvironmentThreadShell>["kind"] | "work" | "proposal";
};
type OnDecided = ((label: string) => void) | undefined;
type DecisionFooter = ((writeAnswer: (() => void) | null) => ReactNode) | undefined;

export function nukoDecidesInPlace(item: Item): boolean {
  return (
    item.kind === "approval" ||
    (item.kind === "question" && item.questionId !== undefined) ||
    (item.kind === "proposal" && item.proposalId !== undefined)
  );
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

function useApprovalTitle(requestKind: string | undefined): string {
  const gt = useGT();
  switch (requestKind) {
    case "command":
      return gt`Run this command?`;
    case "file-change":
      return gt`Change this file?`;
    case "file-read":
      return gt`Read this file?`;
    case "permission":
      return gt`Grant this permission?`;
    case "mcp-elicitation":
      return gt`Give this app access?`;
    default:
      return gt`Needs an approval`;
  }
}

function ApprovalDecision(props: {
  readonly request: NonNullable<ReturnType<typeof nukoApprovalRequestOf>>;
  readonly bare: boolean;
  readonly onDecided: OnDecided;
}) {
  const gt = useGT();
  const { thread, requestId } = props.request;
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const pending = requests?.approvals.find((candidate) => candidate.requestId === requestId);
  const [seen, setSeen] = useState(pending);
  if (pending !== undefined && pending !== seen) setSeen(pending);
  const approval = pending ?? seen;
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canOperate =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) && connected;
  const respond = useAtomCommand(threadEnvironment.respondToApproval);
  const botRef = useNukoWorkerBot(thread);
  const answering = useRef(false);
  const [picked, setPicked] = useState<ProviderApprovalDecision | null>(null);
  const responding = picked !== null;
  const title = useApprovalTitle(approval?.requestKind);
  if (approval === undefined) return <Loading />;
  const answer = async (_requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (answering.current) return;
    answering.current = true;
    setPicked(decision);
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
    if (result._tag === "Success") {
      props.onDecided?.(
        decision === "decline" || decision === "cancel"
          ? gt({ context: "an approval request was answered" })`Declined`
          : gt({ context: "an approval request was answered" })`Approved`,
      );
      return;
    }
    answering.current = false;
    setPicked(null);
  };
  const always = (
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
  );
  return (
    <View className="gap-2">
      <PendingApprovalCard
        environmentId={thread.environmentId}
        canOperateThread={canOperate}
        approval={approval}
        respondingApprovalId={responding ? requestId : null}
        onRespond={answer}
        {...(props.bare
          ? { nukoTitle: approval.appName ?? title, nukoMore: always, nukoPicked: picked }
          : {})}
      />
      {props.bare ? null : always}
    </View>
  );
}

function QuestionDecision(props: {
  readonly item: Item;
  readonly questionId: string;
  readonly bare: boolean;
  readonly onDecided: OnDecided;
  readonly footer: DecisionFooter;
  readonly onOpenChat: () => void;
}) {
  const gt = useGT();
  const { bot } = props.item;
  const chat = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId: bot.environmentId, input: { threadId: bot.id } }),
  ).data;
  const card = chat?.questions?.find((question) => question.questionId === props.questionId);
  if (card === undefined) return <Loading />;
  const writeAnswer = () => {
    const key = scopedThreadKey(bot.environmentId, bot.id);
    setNukoAnswerChoice(key, { kind: "card", questionId: card.questionId });
    setComposerDraftNukoAnswer(key, {
      kind: "question",
      questionId: card.questionId,
      question: card.question,
      explicit: true,
    });
    props.onOpenChat();
  };
  return (
    <>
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
        bare={props.bare}
        onAnswered={(label) =>
          props.onDecided?.(
            card.draft === undefined
              ? gt({
                  context: "a Bot's question was answered, then the answer",
                })`${{ name: bot.title }}: ${{ answer: label }}`
              : label,
          )
        }
        onSomethingElse={writeAnswer}
      />
      {props.footer?.(card.draft === undefined ? writeAnswer : null)}
    </>
  );
}

function ProposalDecision(props: {
  readonly item: Item;
  readonly proposalId: string;
  readonly bare: boolean;
  readonly onDecided: OnDecided;
}) {
  const { bot } = props.item;
  const chat = useEnvironmentQuery(
    botChatEnvironment.live({ environmentId: bot.environmentId, input: { threadId: bot.id } }),
  ).data;
  const proposal = chat?.proposals.find((entry) => entry.proposalId === props.proposalId);
  if (proposal === undefined) return <Loading />;
  return (
    <NukoProposalCard
      environmentId={bot.environmentId}
      botThreadId={bot.id}
      botName={bot.title}
      bare={props.bare}
      onDecided={props.onDecided}
      event={{
        kind: "instructions",
        proposalId: proposal.proposalId,
        reason: proposal.reason,
        ...(proposal.forAllBots === undefined ? {} : { forAllBots: proposal.forAllBots }),
        ...(proposal.target === undefined ? {} : { target: proposal.target }),
      }}
    />
  );
}

export function NukoDecisionBody(props: {
  readonly item: Item;
  readonly bare: boolean;
  readonly onOpen: () => void;
  readonly onDecided?: OnDecided;
  readonly footer?: DecisionFooter;
}) {
  const { item, bare, onDecided, footer } = props;
  const request = nukoApprovalRequestOf(item);
  if (request !== null)
    return (
      <>
        <ApprovalDecision
          key={request.requestId}
          request={request}
          bare={bare}
          onDecided={onDecided}
        />
        {footer?.(null)}
      </>
    );
  if (item.questionId !== undefined)
    return (
      <QuestionDecision
        key={item.questionId}
        item={item}
        questionId={item.questionId}
        bare={bare}
        onDecided={onDecided}
        footer={footer}
        onOpenChat={props.onOpen}
      />
    );
  if (item.proposalId !== undefined)
    return (
      <>
        <ProposalDecision
          key={item.proposalId}
          item={item}
          proposalId={item.proposalId}
          bare={bare}
          onDecided={onDecided}
        />
        {footer?.(null)}
      </>
    );
  return null;
}

export function NukoDecision(props: { readonly item: Item; readonly onOpen: () => void }) {
  const gt = useGT();
  return (
    <View className="gap-1 px-4 pb-3">
      <NukoDecisionBody item={props.item} bare={false} onOpen={props.onOpen} />
      <Button
        size="compact"
        tone="text"
        label={props.item.worker === null ? gt`Open chat` : gt`Open thread`}
        onPress={props.onOpen}
      />
    </View>
  );
}
