import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { environmentThreadShells, environmentThreads } from "../../../state/threads";
import { selectWorkspaceDetail } from "../../layout/workspace/workspace-detail-selection";
import { NeedsYouRow } from "../NukoHomeBots";
import { PendingRoutineChange } from "../routines/BotRoutinesSection";
import { routineEnvironment } from "../routines/routinesState";
import {
  checkPushRequest,
  type PushRequest,
  type PushReview,
  type PushRoutine,
} from "./pushNotificationResponse";

type OpenThread = (threadId: ScopedThreadRef["threadId"]) => void;

function ReviewFallback(props: {
  readonly status: "loading" | "resolved" | "unavailable";
  readonly openChat: () => void;
}) {
  const gt = useGT();
  return (
    <View className="items-center gap-3 px-4 py-4">
      <Text className="text-center text-foreground-muted">
        {props.status === "loading"
          ? gt`Loading…`
          : props.status === "resolved"
            ? gt`This item is no longer waiting for you.`
            : gt`Open the chat to review this item.`}
      </Text>
      <Button label={gt`Open chat`} onPress={props.openChat} />
    </View>
  );
}

function RequestReview(props: { readonly target: PushRequest; readonly openThread: OpenThread }) {
  const { target, openThread } = props;
  const { environmentId, botThreadId, threadId, requestId } = target;
  const bot = useAtomValue(
    environmentThreadShells.threadShellAtom({ environmentId, threadId: botThreadId }),
  );
  const worker = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const live = useAtomValue(environmentThreads.stateAtom(environmentId, threadId));
  const openChat = () => openThread(threadId);
  if (AsyncResult.isFailure(live))
    return <ReviewFallback status="unavailable" openChat={openChat} />;
  if (!AsyncResult.isSuccess(live)) return <ReviewFallback status="loading" openChat={openChat} />;
  if (live.value.status === "deleted")
    return <ReviewFallback status="resolved" openChat={openChat} />;
  if (Option.isSome(live.value.error))
    return <ReviewFallback status="unavailable" openChat={openChat} />;
  if (live.value.status !== "live") return <ReviewFallback status="loading" openChat={openChat} />;
  const projection = Option.getOrNull(live.value.data);
  const pending = projection === null ? null : checkPushRequest(target, projection);
  if (pending === null) return <ReviewFallback status="resolved" openChat={openChat} />;
  if (!nukoIsBot(bot) || !worker)
    return <ReviewFallback status="unavailable" openChat={openChat} />;
  const asked = bot.botConfig.approvalQuestions?.find(
    (question) => question.threadId === threadId && question.requestId === requestId,
  );
  const question = asked?.question ?? pending.question;
  return (
    <NeedsYouRow
      key={requestId}
      item={{
        key: requestId,
        bot,
        worker: threadId === botThreadId ? null : worker,
        kind: target.kind,
        requestId,
        since: DateTime.formatIso(pending.since),
        ...(question === undefined ? {} : { question }),
      }}
      pane="screen"
      open
      onToggle={openChat}
      onSelect={openChat}
    />
  );
}

function RoutineReview(props: { readonly target: PushRoutine; readonly openThread: OpenThread }) {
  const { target, openThread } = props;
  const { environmentId, botThreadId, routineTaskId } = target;
  const bot = useAtomValue(
    environmentThreadShells.threadShellAtom({ environmentId, threadId: botThreadId }),
  );
  const live = useAtomValue(routineEnvironment.live({ environmentId, input: {} }));
  const canDecide = useAtomValue(routineEnvironment.decide.permissionAtom(environmentId));
  const openChat = () => openThread(botThreadId);
  if (!AsyncResult.isSuccess(live) || live.waiting)
    return (
      <ReviewFallback
        status={AsyncResult.isFailure(live) ? "unavailable" : "loading"}
        openChat={openChat}
      />
    );
  const pending = live.value.routines.find(
    (routine) => routine.task.id === routineTaskId && routine.botThreadId === botThreadId,
  )?.pendingChange;
  if (pending == null) return <ReviewFallback status="resolved" openChat={openChat} />;
  return (
    <>
      {nukoIsBot(bot) ? (
        <NeedsYouRow
          item={{
            key: routineTaskId,
            bot,
            worker: null,
            kind: "routine",
            routine: { title: pending.title },
            since: pending.requestedAt,
          }}
          pane="screen"
          open={false}
          onToggle={openChat}
          onSelect={openChat}
        />
      ) : null}
      <View className="px-4">
        <PendingRoutineChange
          change={pending}
          environmentId={environmentId}
          taskId={routineTaskId}
          timeZone={live.value.timeZone}
          canDecide={canDecide}
        />
      </View>
    </>
  );
}

export function PushNeedsYouRouteScreen({ route }: StaticScreenProps<{ target: PushReview }>) {
  const navigation = useNavigation();
  const gt = useGT();
  const { target } = route.params;
  const openThread: OpenThread = (threadId) =>
    navigation.dispatch(
      selectWorkspaceDetail({
        name: "Thread",
        params: { environmentId: target.environmentId, threadId },
      }),
    );
  return (
    <ScreenContent>
      <SheetHeader title={gt`Needs you`} onClose={() => navigation.goBack()} />
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentContainerClassName="gap-3 pb-6 pt-2"
        contentInsetAdjustmentBehavior="automatic"
      >
        {target.kind === "routine" ? (
          <RoutineReview target={target} openThread={openThread} />
        ) : (
          <RequestReview target={target} openThread={openThread} />
        )}
      </ScrollView>
    </ScreenContent>
  );
}
