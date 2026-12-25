import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  nukoGroupQueue,
  nukoIsFromBot,
  nukoMovesInGroup,
} from "@t3tools/client-runtime/nuko/queue-groups"; // nuko:
import {
  resolveUserMessagePresentation,
  withoutVoiceReferences,
} from "@t3tools/client-runtime/user-message";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isBotSystemMessage } from "@t3tools/contracts/bots";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { msg, part, plural, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAssetUrl } from "../../state/assets";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { ThreadDisclosureChevron } from "./thread-work-log";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useModelMentions } from "../../state/model-mentions";
import { assetImageSource } from "../../lib/assetImageSource";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  beginQueuedRunEdit,
  isQueuedRunEditSaving,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/queued-run-edit";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  buildCancelQueuedRunCommand,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";
import { botChatEnvironment } from "../nuko/botChat/botChatState"; // nuko:
import {
  nukoIsQuestionAnswerMessage,
  nukoQuestionAnswerDisplayText,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards"; // nuko:

const REMOVE_ACTION_WIDTH = 76;
const THUMBNAIL_LIMIT = 3;
const EMPTY_QUEUED_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-queue-count:empty"),
);

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type QueueAction = "steer" | "edit" | "moveUp" | "moveDown" | "remove";

function useThreadQueueWorkflow(target: QueueTarget) {
  return useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
}

const EMPTY_QUEUE_WORKFLOW_ATOM = Atom.make<ReturnType<typeof useThreadQueueWorkflow>>(null).pipe(
  Atom.withLabel("mobile-thread-queue-workflow:empty"),
);

/** nuko: how many messages of the owner wait, or, when none does, how many from Bots. */
export function useThreadQueuedCount(target: QueueTarget | null) {
  const shell = useQuietThreadShell(target);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const botDeveloperView = AsyncResult.isSuccess(preferences)
    ? preferences.value.botDeveloperView === true
    : false;
  const hideBotSystemQueued = nukoIsBot(shell, true) && !botDeveloperView;
  const rawCount = useAtomValue(
    target === null ? EMPTY_QUEUED_COUNT_ATOM : environmentThreadDetails.queuedCountAtom(target),
  );
  const workflow = useAtomValue(
    target !== null && rawCount > 0
      ? environmentThreadDetails.queueWorkflowAtom(target)
      : EMPTY_QUEUE_WORKFLOW_ATOM,
  );
  if (workflow === null) return { count: rawCount, fromBots: false };
  const { own, fromBots } = nukoGroupQueue(
    workflow.queuedRuns.filter(
      (entry) => !hideBotSystemQueued || !entry.message || !isBotSystemMessage(entry.message),
    ),
  );
  return own.length > 0
    ? { count: own.length, fromBots: false }
    : { count: fromBots.length, fromBots: true };
}

type QueuedRunMessage = NonNullable<
  NonNullable<ReturnType<typeof useThreadQueueWorkflow>>["queuedRuns"][number]["message"]
>;

// nuko: the name alone, for a Bot's row and its screen reader label
function useQueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const gt = useGT();
  const { attribution, scheduledTaskId } = resolveUserMessagePresentation(props.message);
  const senderThreadId = attribution === "agent" ? props.message.senderThreadId : undefined;
  // A linked environment's agent sent it from a thread there.
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderShell = useQuietThreadShell(
    linkedSender ?? (senderThreadId ? scopeThreadRef(props.environmentId, senderThreadId) : null),
  );
  const tasks = useEnvironmentQuery(
    scheduledTaskId
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const sender =
    attribution === "automation"
      ? {
          icon: "calendar.badge.clock" as const,
          label:
            tasks.data?.tasks.find((task) => task.id === scheduledTaskId)?.title ?? gt`Automation`,
        }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: senderShell?.title.trim() || linkedSender?.title.trim() || gt`Agent`,
          }
        : attribution === "t3code"
          ? { icon: null, label: gt`Sent by Nuko` }
          : null;
  return sender; // nuko:
}

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const sender = useQueuedRunSender(props); // nuko:
  if (sender === null) return null;
  return (
    <View className="flex-row items-center gap-1">
      {sender.icon ? (
        <SymbolView
          name={sender.icon}
          size={11}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      ) : null}
      <Text
        numberOfLines={1}
        className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
      >
        {sender.label}
      </Text>
    </View>
  );
}

export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  const theme = useUniwindTheme();
  const target = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const workflow = useThreadQueueWorkflow(target);
  const threadShell = useQuietThreadShell(target);
  const workspaceMissing = useMissingWorkspace(threadShell) !== null;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const botDeveloperView = AsyncResult.isSuccess(preferences)
    ? preferences.value.botDeveloperView === true
    : false;
  const hideBotSystemQueued = nukoIsBot(threadShell, true) && !botDeveloperView;
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const isSavingEdit = useQueuedRunEditSaving(threadKey);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount: pendingRequests?.userInputs.length ?? 0,
    },
    m,
  );
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, "promote queued message");
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun, "reorder queued message");
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const resumeHeldQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const [resuming, setResuming] = useState(false);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const busyRef = useRef(false);
  const queuedRuns = (workflow?.queuedRuns ?? []).filter(
    (entry) => !hideBotSystemQueued || !entry.message || !isBotSystemMessage(entry.message),
  );
  const { own, fromBots } = nukoGroupQueue(queuedRuns); // nuko: the owner's messages first
  // nuko: open at once when nothing else waits
  const [botsToggled, setBotsToggled] = useState<boolean | null>(null);
  const botsOpen = botsToggled ?? own.length === 0; // nuko:
  const [openBotRunId, setOpenBotRunId] = useState<RunId | null>(null); // nuko:
  const hasQueuedCardAnswer = queuedRuns.some(({ run }) =>
    nukoIsQuestionAnswerMessage(run.userMessageId),
  );
  const botChatQuestions = useEnvironmentQuery(
    hasQueuedCardAnswer
      ? botChatEnvironment.live({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        })
      : null,
  ).data?.questions;
  const mentionedModels = useModelMentions(
    target.environmentId,
    queuedRuns.map(({ text }) => text).join("\n"),
  );
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  // nuko: a message moves among those of its own group
  const movesFor = (runId: RunId) => {
    const group = own.some(({ run }) => run.id === runId) ? own : fromBots;
    const index = group.findIndex(({ run }) => run.id === runId);
    return canOperate ? nukoMovesInGroup(queuedRuns, group, index, m) : [];
  };

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator once the server-side queue empties after it had runs
  useEffect(() => {
    if (queuedRuns.length > 0) {
      hadQueuedRuns.current = true;
      return;
    }
    if (hadQueuedRuns.current) navigation.goBack();
  }, [navigation, queuedRuns.length]);

  const act = async (runId: RunId, action: QueueAction) => {
    if (busyRef.current) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    if (index < 0) return;
    if (action === "edit") {
      if (editBlockedReason !== null || isSavingEdit || isQueuedRunEditSaving(threadKey)) return;
      const entry = queuedRuns[index]!;
      void Haptics.selectionAsync();
      beginQueuedRunEdit(
        threadKey,
        {
          runId,
          messageId: entry.messageId,
          originalText: entry.text,
          modelSelection: entry.message?.followsThreadSelection
            ? (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection
                .thread.modelSelection ?? entry.run.modelSelection)
            : entry.run.modelSelection,
          followsThreadSelection: entry.message?.followsThreadSelection === true,
          existingAttachments: entry.attachments,
          ...(entry.context ? { context: entry.context } : {}),
        },
        makeQueuedRunsAtom({
          threadId: target.threadId,
          snapshot: threadEnvironment.snapshotAtom(target.environmentId),
          detailStatus: environmentThreadDetails.statusAtom(target),
          runs: Atom.make(
            (get) => get(environmentThreadDetails.quietThreadAtom(target))?.projection.runs ?? null,
          ),
        }),
      );
      navigation.goBack();
      return;
    }
    const beforeRunId = movesFor(runId).find(({ id }) => id === action)?.beforeRunId; // nuko:
    if (action !== "steer" && action !== "remove" && beforeRunId === undefined) return;
    if (action === "steer" && workspaceMissing) return;
    busyRef.current = true;
    setBusyRunId(runId);
    void Haptics.selectionAsync();
    const result =
      beforeRunId !== undefined
        ? await reorder({
            ...target,
            input: { threadId: target.threadId, runId, beforeRunId },
          })
        : action === "remove"
          ? await cancel(buildCancelQueuedRunCommand({ ...target, runId }))
          : workflow?.canSendNow
            ? await resume({ ...target, input: { threadId: target.threadId, runId } })
            : workflow?.activeRun && workflow.canPromoteToSteer
              ? await promote({
                  ...target,
                  input: {
                    threadId: target.threadId,
                    queuedRunId: runId,
                    targetRunId: workflow.activeRun.id,
                  },
                })
              : null;
    busyRef.current = false;
    setBusyRunId(null);
    if (action !== "remove" && result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        beforeRunId !== undefined
          ? m(msg("Could not save the queued message"))
          : m(msg("Could not send queued message")),
        errorDisplayMessage(error, m) ?? m(msg("Try again.")),
      );
    }
  };

  const renderRow = (
    { run, text, attachments, context, message, ...entry }: (typeof queuedRuns)[number],
    index: number,
  ) => {
    const answerQuestionId = nukoQuestionAnswerQuestionId(run.userMessageId);
    const controls = resolveThreadQueueRowControls({
      busy: busyRunId !== null,
      canPromoteToSteer:
        !workspaceMissing &&
        (workflow?.canPromoteToSteer ?? false) &&
        !entry.stopBlocksPromotion &&
        (!entry.startsOwnTurn || workflow?.promoteSkipsCompaction === true),
      canSendNow: !workspaceMissing && workflow?.canSendNow === true,
      editBlocked: editBlockedReason !== null,
      isEditing: editing?.runId === run.id,
      isSavingEdit,
      isGuestMessage:
        context?.guest !== undefined || nukoIsQuestionAnswerMessage(run.userMessageId), // nuko: a card stores the answer
      text:
        answerQuestionId !== null
          ? nukoQuestionAnswerDisplayText(
              withoutVoiceReferences(text, context, attachments),
              botChatQuestions?.find((question) => question.questionId === answerQuestionId),
            )
          : withoutVoiceReferences(text, context, attachments), // nuko: card already shows the question
    });
    const title =
      composerModelMentionsToPlainText(
        controls.displayText,
        (source) => mentionedModels.find((model) => model.source === source)?.label,
      ) || (attachments.length > 0 ? gt`Attachments` : gt`Queued message`);
    // nuko: a Bot's message opens in place, and only then offers to be sent early
    if (message && nukoIsFromBot({ message }))
      return (
        <BotUpdateRow
          key={run.id}
          open={openBotRunId === run.id}
          onToggle={() => {
            // The group stays open around a row being read when the owner's message arrives.
            setBotsToggled(true);
            setOpenBotRunId((open) => (open === run.id ? null : run.id));
          }}
          environmentId={target.environmentId}
          message={message}
          text={title}
          attachments={attachments}
          onPressPreview={setPreviewFile}
          canSend={controls.canSend}
          canRemove={controls.canDismiss}
          onSend={() => void act(run.id, "steer")}
          onRemove={() => void act(run.id, "remove")}
        />
      );
    return (
      <View key={run.id} className="flex-row items-center bg-sheet">
        <QueueRowSwipeable
          enabled={busyRunId === null && controls.canDismiss}
          background={theme["--color-sheet"]}
          onRemove={() => void act(run.id, "remove")}
        >
          <View className="mx-5 flex-row items-center border-b border-border">
            <Menu
              accessibilityLabel={gt`Actions for queued message ${{ number: index + 1 }}`}
              shouldOpenOnLongPress
              style={{ flex: 1 }}
              actions={[
                ...(workflow?.canPromoteToSteer || workflow?.canSendNow
                  ? [
                      {
                        id: "steer",
                        title: gt`Send now`,
                        attributes: { disabled: !controls.canSend },
                        image: "arrow.up",
                      },
                    ]
                  : []),
                ...movesFor(run.id).map(({ id, title, beforeRunId }) => ({
                  id,
                  title,
                  image: id === "moveUp" ? "chevron.up" : "chevron.down",
                  attributes: {
                    disabled: resuming || busyRunId !== null || beforeRunId === undefined,
                  },
                })),
                {
                  id: "edit",
                  title: gt({ context: "verb, menu action" })`Edit`,
                  attributes: { disabled: !controls.canEdit },
                  image: "pencil",
                },
                {
                  id: "remove",
                  title: gt({ context: "verb, menu action" })`Remove`,
                  attributes: { disabled: !controls.canDismiss, destructive: true },
                },
              ]}
              onPressAction={({ nativeEvent }) =>
                void act(run.id, nativeEvent.event as QueueAction)
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={title}
                accessibilityHint={
                  controls.canEdit
                    ? gt`Opens this message in the composer for editing`
                    : (editBlockedReason ?? undefined)
                }
                disabled={!controls.canEdit}
                onPress={() => void act(run.id, "edit")}
                className="min-h-14 flex-row items-center gap-2.5 py-2.5 active:opacity-70"
              >
                <QueueAttachmentThumbnails
                  environmentId={target.environmentId}
                  attachments={attachments}
                  onPressPreview={setPreviewFile}
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  {message ? (
                    <QueuedRunSender environmentId={target.environmentId} message={message} />
                  ) : null}
                  <Text
                    className={
                      controls.isEditing
                        ? "text-sm text-foreground-muted"
                        : "text-sm text-foreground"
                    }
                    numberOfLines={1}
                  >
                    {context?.guest === undefined ? null : (
                      <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
                        {`${context.guest.name}  `}
                      </Text>
                    )}
                    {title}
                  </Text>
                </View>
                {controls.isEditing ? (
                  <Text className="shrink-0 text-2xs tracking-wide text-primary">
                    {gt({
                      context: "status badge on the queued message being edited",
                    })`Editing`.toUpperCase()}
                  </Text>
                ) : null}
              </Pressable>
            </Menu>
            {workflow?.canPromoteToSteer || workflow?.canSendNow ? (
              // Outside the edit row and full row height, so a near miss never opens the editor.
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Send now, queued message ${{ number: index + 1 }}`}
                disabled={!controls.canSend}
                onPress={() => void act(run.id, "steer")}
                className="shrink-0 justify-center self-stretch pl-4 active:opacity-70 disabled:opacity-40"
              >
                <View className="min-h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-4">
                  <SymbolView
                    name="arrow.up"
                    size={13}
                    tintColorClassName="accent-primary-foreground"
                  />
                  <Text className="font-t3-medium text-sm text-primary-foreground">
                    <T>Send now</T>
                  </Text>
                </View>
              </Pressable>
            ) : null}
          </View>
        </QueueRowSwipeable>
      </View>
    );
  };

  // nuko:
  const botsLine = gt`${plural(
    { count: fromBots.length },
    {
      one: part`${{ count: fromBots.length }} update from Bots`,
      other: part`${{ count: fromBots.length }} updates from Bots`,
    },
  )}`;

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View className="gap-2 px-5 py-3">
          <Text className="text-sm text-foreground-muted">
            <T>Queue paused</T>
          </Text>
          <Button
            label={gt`Resume queue`}
            disabled={workspaceMissing || resuming || busyRunId !== null}
            onPress={async () => {
              if (workspaceMissing || busyRef.current) return;
              busyRef.current = true;
              setResuming(true);
              const result = await resumeHeldQueue({
                ...target,
                input: { threadId: target.threadId },
              });
              busyRef.current = false;
              setResuming(false);
              // A usage limit holds the queue until the composer's Resume thread continues the run.
              if (result._tag === "Failure") {
                if (!isAtomCommandInterrupted(result)) {
                  const error = squashAtomCommandFailure(result);
                  Dialog.alert(
                    gt`Could not resume queue`,
                    errorDisplayMessage(error, m) ?? gt`Try again.`,
                  );
                }
                return;
              }
              armAgentAwarenessLiveActivityForLocalWork({
                environmentId: target.environmentId,
                threadTitle: threadShell?.title ?? "",
                projectTitle:
                  appAtomRegistry.get(environmentServerConfigsAtom).get(target.environmentId)
                    ?.environment.label ?? "Nuko",
              });
            }}
          />
        </View>
      ) : null}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">{editBlockedReason}</Text>
      ) : null}
      {queuedRuns.length === 0 ? (
        <Text className="px-5 pt-6 text-center text-sm text-foreground-muted">
          <T>No messages waiting in this queue.</T>
        </Text>
      ) : null}
      {/* nuko: what Bots sent comes after the owner's own */}
      {own.map(renderRow)}
      {fromBots.length > 0 ? (
        <View className={own.length > 0 ? "mt-3" : undefined}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={botsLine}
            accessibilityState={{ expanded: botsOpen }}
            onPress={() => {
              void Haptics.selectionAsync();
              setBotsToggled(!botsOpen);
            }}
            className="mx-5 min-h-14 flex-row items-center gap-2.5 border-b border-border active:opacity-70"
          >
            <SymbolView
              name="bubble.left.and.bubble.right"
              size={15}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
            <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{botsLine}</Text>
            <ThreadDisclosureChevron
              expanded={botsOpen}
              collapsedDirection="down"
              size={13}
              tintColor={theme["--color-foreground-muted"]}
            />
          </Pressable>
          {botsOpen ? fromBots.map(renderRow) : null}
        </View>
      ) : null}
    </ScrollView>
  );

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          title={gt({ context: "title of the queued messages sheet" })`Queued`}
          onClose={() => navigation.goBack()}
        />
        <ScreenContent>{content}</ScreenContent>
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </GestureHandlerRootView>
  );
}

/** nuko: closed it shows who sent it and the first line, open the whole message and what to do. */
function BotUpdateRow(props: {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
  readonly canSend: boolean;
  readonly canRemove: boolean;
  readonly onSend: () => void;
  readonly onRemove: () => void;
}) {
  const sender = useQueuedRunSender(props)?.label;
  return (
    <View
      className={`mx-5 flex-row gap-2.5 border-b border-border ${props.open ? "items-start" : "items-center"}`}
    >
      {props.attachments.length > 0 ? (
        <View className={props.open ? "pt-3" : undefined}>
          <QueueAttachmentThumbnails
            environmentId={props.environmentId}
            attachments={props.attachments}
            onPressPreview={props.onPressPreview}
          />
        </View>
      ) : null}
      <View className="min-w-0 flex-1">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.open }}
          accessibilityLabel={sender ? `${sender}, ${props.text}` : props.text}
          onPress={props.onToggle}
          className="min-h-14 justify-center gap-0.5 py-2.5 active:opacity-70"
        >
          {sender ? (
            <Text numberOfLines={1} className="font-t3-medium text-2xs text-foreground-muted">
              {sender}
            </Text>
          ) : null}
          <Text className="text-sm text-foreground" {...(props.open ? {} : { numberOfLines: 1 })}>
            {props.text}
          </Text>
        </Pressable>
        {props.open ? (
          <View className="flex-row flex-wrap items-center gap-x-5 pb-2">
            {props.canSend ? (
              <Pressable
                accessibilityRole="button"
                onPress={props.onSend}
                className="min-h-[44px] justify-center active:opacity-70"
              >
                <Text className="font-t3-medium text-sm text-primary">
                  <T>Send now</T>
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={!props.canRemove}
              onPress={props.onRemove}
              className="min-h-[44px] justify-center active:opacity-70 disabled:opacity-40"
            >
              <Text className="font-t3-medium text-sm text-foreground-muted">
                <T context="verb, menu action">Remove</T>
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const gt = useGT();
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll.
      failOffsetY={[-12, 12]}
      containerStyle={{ backgroundColor: props.background, flex: 1 }}
      childrenContainerStyle={{ backgroundColor: props.background }}
      onSwipeableOpen={(direction) => {
        // oxlint-disable-next-line typescript/no-unsafe-enum-comparison -- SwipeDirection.RIGHT is the string "right" at runtime, and comparing the literal avoids a runtime import of the enum from the library's internal props module
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{ width: REMOVE_ACTION_WIDTH }}
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
          <Text className="pt-1 text-2xs font-t3-medium text-danger-foreground">
            {gt({ context: "verb, menu action" })`Remove`}
          </Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}

function QueueAttachmentThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.filter((attachment) => attachment.mimeType.startsWith("image/"));
  const gallery = images.map((attachment) => queueImagePreview(props.environmentId, attachment));
  const shown = images.slice(0, THUMBNAIL_LIMIT);
  const overflow = props.attachments.length - shown.length;
  if (props.attachments.length === 0) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {shown.map((attachment) => (
        <QueueAttachmentThumbnail
          key={attachment.id}
          environmentId={props.environmentId}
          attachment={attachment}
          onPress={() =>
            props.onPressPreview({
              ...queueImagePreview(props.environmentId, attachment),
              gallery,
            })
          }
        />
      ))}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {shown.length === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function queueAttachmentResource(attachment: ChatAttachment) {
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
}

function queueImagePreview(environmentId: EnvironmentId, attachment: ChatAttachment) {
  const resource = queueAttachmentResource(attachment);
  return {
    kind: "image",
    environmentId,
    resource,
    name: attachment.name,
    mimeType: attachment.mimeType,
    actionsSource: {
      name: attachment.name,
      mimeType: attachment.mimeType,
      environmentId,
      resource,
    },
  } as const;
}

function QueueAttachmentThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly onPress: () => void;
}) {
  const resource = queueAttachmentResource(props.attachment);
  const url = useAssetUrl(props.environmentId, resource);
  const gt = useGT();
  return (
    // Its own press target, so tapping an image previews it instead of editing the message.
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={gt`Open ${{ name: props.attachment.name }}`}
      hitSlop={6}
      onPress={props.onPress}
      className="active:opacity-70"
    >
      {url === null ? (
        <View className="h-6 w-6 rounded bg-subtle" />
      ) : (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={{ width: 24, height: 24, borderRadius: 4 }}
          accessibilityIgnoresInvertColors
        />
      )}
    </Pressable>
  );
}
