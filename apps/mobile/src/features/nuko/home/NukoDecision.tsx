import { useAtomValue } from "@effect/atom-react";
import {
  NUKO_APPROVAL_DELIVERY_WAIT_MS,
  nukoApprovalDeliveryStatus,
  nukoWaitForApprovalDelivery,
} from "@t3tools/client-runtime/nuko/approval-rules";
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
import { NukoQuestionCard } from "../botChat/NukoQuestionCard";
import { checkApproval } from "../push/pushResponseRuntime";
import { heldApproval, type HeldDecision, type HeldRequest } from "./heldDecision";

type Item = NukoNeedsYouItem<EnvironmentThreadShell>;

export function nukoDecidesInPlace(item: Item): boolean {
  return item.kind === "approval" || (item.kind === "question" && item.questionId !== undefined);
}

function Loading() {
  const gt = useGT();
  return <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>;
}

const DELIVERY_WATCH_MS = 15 * 60_000;

function ApprovalDecision(props: { readonly request: HeldRequest; readonly onOpen: () => void }) {
  const gt = useGT();
  const { thread, requestId } = props.request;
  const approval = heldApproval(
    props.request,
    useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread)),
  );
  const connected = Option.isSome(usePreparedConnection(thread.environmentId));
  const canOperate =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) && connected;
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const botRef = useNukoWorkerBot(thread);
  const answering = useRef(false);
  const [responding, setResponding] = useState(false);
  const [problem, setProblem] = useState<"failed" | "unsure" | "elsewhere" | null>(null);
  if (approval === "loading") return <Loading />;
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
    setResponding(false);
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
    setResponding(true);
    setProblem(null);
    void Haptics.selectionAsync();
    const { environmentId, threadId } = thread;
    const result = await respond({ environmentId, input: { threadId, requestId, decision } });
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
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
  return (
    <View className="gap-2">
      <PendingApprovalCard
        environmentId={thread.environmentId}
        canOperateThread={canOperate}
        approval={approval}
        respondingApprovalId={responding ? requestId : null}
        onRespond={answer}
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
        <ApprovalDecision key={request.requestId} request={request} onOpen={props.onOpen} />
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
