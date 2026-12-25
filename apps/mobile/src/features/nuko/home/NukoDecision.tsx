import { useAtomValue } from "@effect/atom-react";
import {
  NUKO_APPROVAL_DELIVERY_WAIT_MS,
  nukoApprovalDeliveryStatus,
  nukoWaitForApprovalDelivery,
} from "@t3tools/client-runtime/nuko/approval-rules";
import type { NukoNeedsYouItem } from "@t3tools/client-runtime/nuko/bot-chain";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import { setNukoAnswerChoice } from "@t3tools/client-runtime/nuko/composer-typing";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { nukoQuestionOptions } from "@t3tools/contracts/nuko/botChat";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Haptics from "expo-haptics";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { appAtomRegistry } from "../../../state/atom-registry";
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
import { checkApproval } from "../push/pushResponseRuntime";
import { heldApproval, type HeldDecision, heldRequest, type HeldRequest } from "./heldDecision";

type Item = Omit<DeskItem<EnvironmentThreadShell>, "kind"> & {
  readonly kind: NukoNeedsYouItem<EnvironmentThreadShell>["kind"] | "work" | "proposal";
};
type OnDecided = ((label: string | null) => void) | undefined;
type DecisionFooter = ((writeAnswer: (() => void) | null) => ReactNode) | undefined;

export function nukoDecidesInPlace(item: Item): boolean {
  return (
    heldRequest(item) !== null ||
    (item.kind === "question" && item.questionId !== undefined) ||
    (item.kind === "proposal" && item.proposalId !== undefined)
  );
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

const DELIVERY_WATCH_MS = 15 * 60_000;

function ApprovalDecision(props: {
  readonly request: HeldRequest;
  readonly bare: boolean;
  readonly onDecided?: OnDecided;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { thread, requestId } = props.request;
  const live = heldApproval(
    props.request,
    useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread)),
  );
  const [seen, setSeen] = useState(live);
  if (typeof live === "object" && live !== seen) setSeen(live);
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canOperate =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) && connected;
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const botRef = useNukoWorkerBot(thread);
  const answering = useRef(false);
  const [picked, setPicked] = useState<ProviderApprovalDecision | null>(null);
  const responding = picked !== null;
  const approval = props.bare && responding && typeof live === "string" ? seen : live;
  const title = useApprovalTitle(typeof approval === "string" ? undefined : approval.requestKind);
  const [problem, setProblem] = useState<"failed" | "unsure" | "elsewhere" | null>(null);
  if (approval === "loading") return <Loading />;
  if (approval === "prompt")
    return (
      <View className="gap-2">
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          {gt`Open the chat to review this item.`}
        </Text>
        {props.bare ? (
          <Button fullWidth tone="primary" label={gt`Open thread`} onPress={props.onOpen} />
        ) : null}
      </View>
    );
  if (approval === "gone" || problem === "elsewhere")
    return (
      <Text className="px-4 py-3 text-sm text-foreground-muted">
        {responding
          ? gt({ context: "an approval request was answered" })`Answered`
          : gt`This item is no longer waiting for you.`}
      </Text>
    );
  const finish = () => {
    answering.current = false;
    setPicked(null);
  };
  const watchDelivery = async () => {
    const atom = environmentThreadDetails.threadAtom(thread);
    const retry = setTimeout(finish, NUKO_APPROVAL_DELIVERY_WAIT_MS);
    const delivered = await nukoWaitForApprovalDelivery({
      registry: appAtomRegistry,
      atom,
      requestId,
      timeoutMs: DELIVERY_WATCH_MS,
    });
    clearTimeout(retry);
    if (delivered) return;
    finish();
    if (nukoApprovalDeliveryStatus(appAtomRegistry.get(atom), requestId) !== "failed") return;
    props.onDecided?.(null);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    Dialog.alert(
      gt`Your answer did not reach the worker`,
      gt`It may still be waiting. Open the thread to check.`,
      [
        { text: gt`OK`, style: "cancel" },
        { text: gt`Open thread`, onPress: props.onOpen },
      ],
    );
  };
  const answer = async (_requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (answering.current) return false;
    answering.current = true;
    setPicked(decision);
    setProblem(null);
    void Haptics.selectionAsync();
    const { environmentId, threadId } = thread;
    const result = await respond({ environmentId, input: { threadId, requestId, decision } });
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      props.onDecided?.(
        decision === "decline" || decision === "cancel"
          ? gt({ context: "an approval request was answered" })`Declined`
          : gt({ context: "an approval request was answered" })`Approved`,
      );
      void watchDelivery();
      return true;
    }
    const now = await checkApproval(environmentId, threadId, requestId);
    finish();
    setProblem(now === "answered" ? "elsewhere" : now === "open" ? "failed" : "unsure");
    if (now === "answered") return true;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    return false;
  };
  const always = (
    <NukoAlwaysAllowButton
      botRef={botRef}
      worker={thread}
      approval={{
        requestId,
        requestKind: approval.requestKind,
        detail: approval.detail,
        options: approval.options,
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
      {problem !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-4 text-sm text-danger-foreground"
        >
          {problem === "failed"
            ? gt`Your answer did not go through. Try again, or open the thread.`
            : gt`The connection dropped, so your answer may not have gone through. Open the thread to check.`}
        </Text>
      ) : null}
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
        onAnswered={props.onDecided}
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
  const request = heldRequest(item);
  if (request !== null)
    return (
      <>
        <ApprovalDecision
          key={request.requestId}
          request={request}
          bare={bare}
          onDecided={onDecided}
          onOpen={props.onOpen}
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
        <ApprovalDecision
          key={request.requestId}
          request={request}
          bare={false}
          onOpen={props.onOpen}
        />
      ) : item.questionId === undefined ? null : (
        <QuestionDecision
          key={item.questionId}
          item={item}
          questionId={item.questionId}
          bare={false}
          onDecided={undefined}
          footer={undefined}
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
