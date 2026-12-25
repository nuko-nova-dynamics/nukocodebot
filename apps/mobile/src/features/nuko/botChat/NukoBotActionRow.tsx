import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type NukoRoutineRun,
  type NukoWorkerLineState,
  nukoWorkerLineState,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import { routineApprovalCardState } from "@t3tools/client-runtime/nuko/routines";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotChatEvent, NukoInstructionsProposal } from "@t3tools/contracts/nuko/botChat";
import {
  type NukoMemoryOutcome,
  nukoKeyedLines,
  nukoMemorySaveView,
} from "@t3tools/shared/nuko/chatCards";
import type { NukoBotAction } from "@t3tools/shared/nuko/chatEvent";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, type ScrollViewInstance, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { useQuietThreadShell } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useOpenBotThread } from "../../bots/BotHeaderAvatar";
import { alertOnFailure } from "../routines/routineFailure";
import { feedGivesWay } from "../chat/askPlace";
import { useAskPlace } from "../chat/useAskPlace";
import { useAnswerGuard } from "../useAnswerGuard";
import { nukoShowRoutine } from "../routines/routineFocus";
import { routineEnvironment } from "../routines/routinesState";
import { describeTrigger, webhookRateLabel } from "../routines/routineTrigger";
import { botChatEnvironment } from "./botChatState";
import { nukoCardOutcomeUnknown, type NukoCardRequestFailure } from "./cardRequest";
import { NukoQuestionCard } from "./NukoQuestionCard";
import { NukoAutoApprovedLine } from "../approvalRules/NukoApprovalRuleActions";

/** One plain line: an icon, what the Bot did, and, when it has one, a tap that opens it. */
function ActionLine(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly children: ReactNode;
  readonly onOpen?: () => void;
  /** A short state after the text, kept visible when the text wraps. */
  readonly end?: ReactNode;
}) {
  const body = (
    <>
      <SymbolView
        name={props.icon}
        size={13}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
      <Text className="min-w-0 flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {props.children}
      </Text>
      {props.end}
      {props.onOpen === undefined ? null : (
        <SymbolView
          name="chevron.right"
          size={11}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      )}
    </>
  );
  return props.onOpen === undefined ? (
    <View
      accessible
      accessibilityLabel={props.label}
      className="mb-2 min-h-9 flex-row items-center gap-2 px-1"
    >
      {body}
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onOpen}
      className="mb-2 min-h-11 flex-row items-center gap-2 rounded-xl px-1 active:opacity-60"
    >
      {body}
    </Pressable>
  );
}

function RoutineLine(props: {
  readonly event: Extract<NukoBotChatEvent, { kind: "routine" }>;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { action, title } = props.event;
  const label =
    action === "created"
      ? gt`Created routine ${{ title }}`
      : action === "paused"
        ? gt`Paused routine ${{ title }}`
        : action === "resumed"
          ? gt`Resumed routine ${{ title }}`
          : gt`Changed routine ${{ title }}`;
  return (
    <ActionLine icon="calendar.badge.clock" label={label} onOpen={props.onOpen}>
      {label}
    </ActionLine>
  );
}

/** A Bot's request to run a routine faster than hourly, with Allow and Not now. */
export function RoutineApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly event: Pick<
    Extract<NukoBotChatEvent, { kind: "routine" }>,
    "routineId" | "title" | "requestId" | "requestedAt"
  >;
  readonly onOpen: () => void;
  readonly bare?: boolean;
}) {
  const gt = useGT();
  const place = useAskPlace(scopeThreadRef(props.environmentId, props.botThreadId));
  const m = useMessages();
  const locale = useLocale();
  const live = useEnvironmentQuery(
    routineEnvironment.live({ environmentId: props.environmentId, input: {} }),
  );
  const decide = useAtomCommand(routineEnvironment.decide, {
    label: "routine decide",
    reportFailure: false,
  });
  const canOperate = useAtomValue(routineEnvironment.decide.permissionAtom(props.environmentId));
  const [busy, setBusy] = useState<"allow" | "notNow" | null>(null);
  const routine = live.data?.routines.find((r) => r.task.id === props.event.routineId);
  const state = routineApprovalCardState(routine, props.event);
  const guard = useAnswerGuard(
    (state.kind === "open" ? state.change.requestId : undefined) ?? props.event.routineId,
    state.kind === "open",
  );
  if (live.data == null) return null;
  if (props.bare !== true && feedGivesWay(place, { waits: state.kind === "open" })) return null;
  const bare = props.bare === true;
  const size = bare ? "default" : "compact";
  const title = state.kind === "open" ? state.change.title : props.event.title;
  const answer = async (approve: boolean) => {
    setBusy(approve ? "allow" : "notNow");
    const result = await decide({
      environmentId: props.environmentId,
      input: {
        id: props.event.routineId,
        approve,
        from: "chat",
        ...(state.kind === "open" && state.change.requestId !== undefined
          ? { requestId: state.change.requestId }
          : {}),
      },
    });
    setBusy(null);
    alertOnFailure(approve ? gt`Could not approve routine` : gt`Could not decline routine`, result);
    return result;
  };
  const status =
    state.kind === "allowed"
      ? gt`Allowed. It runs at the new rate now.`
      : state.kind === "replaced"
        ? gt`A newer request replaced this one.`
        : state.kind === "gone"
          ? gt`This routine no longer exists.`
          : state.kind === "notNow"
            ? gt`Not now. It keeps its current settings.`
            : null;
  return (
    <Card bare={bare}>
      <Pressable accessibilityRole="button" onPress={props.onOpen}>
        {bare ? (
          <Text className="px-1 font-t3-bold text-lg text-foreground">
            <T>
              Run <Var>{title}</Var> more often?
            </T>
          </Text>
        ) : (
          <CardTitle icon="calendar.badge.clock">
            <T>
              Run <Var>{title}</Var> more often?
            </T>
          </CardTitle>
        )}
      </Pressable>
      {state.kind === "open" ? (
        <>
          {bare ? (
            <WholeText label={gt`What the routine does`}>{state.change.prompt}</WholeText>
          ) : null}
          <Text className={cn("font-sans text-foreground", bare ? "px-1 text-base" : "text-sm")}>
            {gt`${{
              rate:
                state.change.webhookEveryMs === undefined
                  ? describeTrigger(
                      state.change.schedule,
                      { timeZone: live.data.timeZone, locale },
                      m,
                    )
                  : webhookRateLabel(state.change.webhookEveryMs, m),
            }}. Until you allow it, the routine keeps its current settings.`}
          </Text>
          <View
            className={cn(
              bare ? "gap-2" : "flex-row flex-wrap items-center gap-2 pt-1",
              guard.dimmed,
            )}
          >
            <Button
              size={size}
              fullWidth={bare}
              tone="primary"
              label={gt({ context: "let a Bot's routine run faster" })`Allow`}
              disabled={!canOperate || busy !== null}
              loading={busy === "allow"}
              accessibilityHint={guard.hint}
              onPress={() => guard.press(() => answer(true))}
            />
            <Button
              size={size}
              fullWidth={bare}
              tone="secondary"
              label={gt`Not now`}
              disabled={!canOperate || busy !== null}
              loading={busy === "notNow"}
              accessibilityHint={guard.hint}
              onPress={() => guard.press(() => answer(false))}
            />
          </View>
        </>
      ) : (
        <Text
          className={cn("font-sans text-foreground-muted", bare ? "px-1 text-base" : "text-xs")}
        >
          {status}
        </Text>
      )}
    </Card>
  );
}

/** A worker's state at the end of its line, once it has one worth saying. */
function useWorkerStateText(state: NukoWorkerLineState | null): string | null {
  const gt = useGT();
  switch (state) {
    case null:
    case "working":
      return null;
    case "needs-you":
      return gt`needs you`;
    case "finished":
      return gt({ context: "a worker thread's run ended" })`finished`;
    case "failed":
      return gt({ context: "a worker thread's run ended with an error" })`failed`;
    case "stopped":
      return gt({ context: "a worker thread was stopped before it finished" })`stopped`;
  }
}

function WorkerLine(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const worker = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const title = worker?.title ?? props.title;
  const state = nukoWorkerLineState(worker);
  const stateText = useWorkerStateText(state);
  const line = title === null ? gt`Started a worker` : gt`Started a worker: ${{ title }}`;
  return (
    <ActionLine
      icon="bubble.left"
      label={stateText === null ? line : `${line}, ${stateText}`}
      onOpen={props.onOpen}
      end={
        stateText === null ? null : (
          <Text
            className={cn(
              "shrink-0 text-sm",
              state === "needs-you"
                ? "text-warning-foreground"
                : state === "failed"
                  ? "text-danger-foreground"
                  : "text-foreground-muted",
            )}
            numberOfLines={1}
          >
            {stateText}
          </Text>
        )
      }
    >
      {line}
    </ActionLine>
  );
}

function useBotChatState(environmentId: EnvironmentId, threadId: ThreadId) {
  return useEnvironmentQuery(botChatEnvironment.live({ environmentId, input: { threadId } }));
}

/**
 * Sends a card's answer and keeps track of one that did not come back. Until the card's live
 * state arrives again it hides its buttons and says the outcome is unknown, so an Update that did
 * land shows as applied instead of inviting a second tap.
 */
function useCardAnswer(state: ReturnType<typeof useBotChatState>) {
  const [failure, setFailure] = useState<NukoCardRequestFailure | null>(null);
  // A live subscription never settles, so each value it delivers is the marker of a fresh read.
  const unknown = nukoCardOutcomeUnknown(failure, state.data);
  const send = (request: Promise<{ readonly _tag: string }>) => {
    const seen = state.data;
    return request.then((result) => {
      if (result._tag === "Success") {
        setFailure(null);
        return result;
      }
      setFailure({ seen });
      state.refresh();
      return result;
    });
  };
  return { unknown, send };
}

function UnknownOutcome() {
  return (
    <Text accessibilityRole="alert" className="font-sans text-xs text-warning-foreground">
      <T>
        That did not go through, or its result is unknown. It shows here once Nuko answers again.
      </T>
    </Text>
  );
}

function memoryOutcome(outcome: NukoMemoryOutcome, gt: ReturnType<typeof useGT>): string {
  switch (outcome.kind) {
    case "removed":
      return gt`Removed from memory.`;
    case "partly_removed":
      return gt`Removed from ${{ removed: outcome.removed }}. Still saved: ${{ kept: outcome.kept }}`;
    case "not_removed":
      return gt`Not removed. ${{ kept: outcome.kept }}`;
  }
}

/** A card with a border, as the phone draws cards in a thread. */
function Card(props: { readonly children: ReactNode; readonly bare?: boolean }) {
  return (
    <View
      className={
        props.bare ? "gap-3" : "mb-3 gap-2 rounded-[20px] border border-border bg-card-alt p-4"
      }
    >
      {props.children}
    </View>
  );
}

const CUT_MID_LINE = 266;

function WholeText(props: { readonly label: string; readonly children: string }) {
  const [height, setHeight] = useState(CUT_MID_LINE);
  const box = useRef<ScrollViewInstance>(null);
  return (
    <ScrollView
      ref={box}
      nestedScrollEnabled
      accessibilityLabel={props.label}
      style={{ height: Math.min(height, CUT_MID_LINE) }}
      className="rounded-xl bg-subtle"
      contentContainerClassName="px-3 py-2"
      onContentSizeChange={(_width, content) => {
        setHeight(content);
        if (content > CUT_MID_LINE) box.current?.flashScrollIndicators();
      }}
    >
      <Text className="text-base text-foreground">{props.children}</Text>
    </ScrollView>
  );
}

function CardTitle(props: { readonly icon: AppSymbolName; readonly children: ReactNode }) {
  return (
    <View className="flex-row items-center gap-2">
      <SymbolView name={props.icon} size={14} tintColorClassName="accent-icon" type="monochrome" />
      <Text className="min-w-0 flex-1 font-t3-bold text-sm text-foreground" numberOfLines={2}>
        {props.children}
      </Text>
    </View>
  );
}

/** A memory save from a turn the owner did not start: two lines that open to the whole text. */
function MemoryLine(props: { readonly label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen((value) => !value)}
      className="mb-2 min-h-9 flex-row items-start gap-2 px-1"
    >
      <SymbolView name="brain" size={13} tintColorClassName="accent-icon-muted" type="monochrome" />
      <Text
        selectable={open}
        className="min-w-0 flex-1 font-sans text-sm text-foreground-muted"
        numberOfLines={open ? undefined : 2}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** "Saved to memory" with the text, and Undo when the owner started the turn. */
function MemoryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly event: Extract<NukoBotChatEvent, { kind: "memory" }>;
}) {
  const gt = useGT();
  const { saveId } = props.event;
  const live = useBotChatState(props.environmentId, props.botThreadId);
  const state = live.data;
  const answer = useCardAnswer(live);
  const undo = useAtomCommand(botChatEnvironment.undoMemory, {
    label: "memory undo",
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    botChatEnvironment.undoMemory.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const save = saveId === undefined ? undefined : state?.saves.find((s) => s.saveId === saveId);
  const view = nukoMemorySaveView(save);
  const outcome = view.outcome === null ? null : memoryOutcome(view.outcome, gt);
  const removed = save?.status === "removed";
  const title = props.event.memory === "shared" ? gt`Saved to shared memory` : gt`Saved to memory`;
  return (
    <Card>
      <CardTitle icon="brain">{title}</CardTitle>
      <Text
        selectable
        numberOfLines={6}
        className={cn(
          "font-sans text-sm",
          removed ? "text-foreground-muted line-through" : "text-foreground",
        )}
      >
        {props.event.text}
      </Text>
      {outcome === null ? null : (
        <Text className="font-sans text-xs text-foreground-muted">{outcome}</Text>
      )}
      {answer.unknown ? <UnknownOutcome /> : null}
      {saveId === undefined || view.button === null || answer.unknown ? null : (
        <Button
          size="compact"
          tone="secondary"
          label={
            view.button === "undo"
              ? gt`Undo`
              : gt({ context: "undo a memory save again" })`Try again`
          }
          disabled={!canOperate}
          loading={busy}
          onPress={() => {
            setBusy(true);
            void answer
              .send(
                undo({
                  environmentId: props.environmentId,
                  input: { threadId: props.botThreadId, saveId },
                }),
              )
              .finally(() => setBusy(false));
          }}
        />
      )}
    </Card>
  );
}

function proposalStatus(
  proposal: NukoInstructionsProposal,
  gt: ReturnType<typeof useGT>,
): string | null {
  switch (proposal.status) {
    case "applied":
      if (proposal.target === "voice") {
        return gt`Updated. Every Bot writes this way now.`;
      }
      if (proposal.shared?.saved === true && proposal.shared.note !== undefined) {
        return gt`Updated. Shared memory for every Bot: ${{ note: proposal.shared.note }}`;
      }
      if (proposal.shared?.saved === true) {
        return gt`Updated, and saved to shared memory for every Bot.`;
      }
      if (proposal.shared?.saved === false) {
        return gt`Updated. Not saved to shared memory: ${{ note: proposal.shared.note ?? "" }}`;
      }
      return gt`Updated. These are its instructions now.`;
    case "dismissed":
      return gt`Not now. Its instructions stay as they are.`;
    case "outdated":
      return gt`No longer applies: its instructions changed after this was suggested.`;
    case "open":
      return null;
  }
}

// About eight lines of the change before the list scrolls inside the card.
const DIFF_MAX_HEIGHT = 288;

/** A change the Bot suggests to its own instructions, with Update and Not now. */
export function NukoProposalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly botName: string;
  readonly event: Extract<NukoBotChatEvent, { kind: "instructions" }>;
  readonly bare?: boolean;
  readonly onDecided?: ((label: string) => void) | undefined;
}) {
  const gt = useGT();
  const live = useBotChatState(props.environmentId, props.botThreadId);
  const state = live.data;
  const request = useCardAnswer(live);
  const decide = useAtomCommand(botChatEnvironment.decideProposal, {
    label: "proposal decide",
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    botChatEnvironment.decideProposal.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState<"update" | "dismiss" | null>(null);
  const [diffHeight, setDiffHeight] = useState<number | null>(null);
  const proposal = state?.proposals.find((p) => p.proposalId === props.event.proposalId);
  const deciding = useRef(false);
  const guard = useAnswerGuard(props.event.proposalId, proposal?.status === "open");
  const answer = (decision: "update" | "dismiss") => {
    if (deciding.current) return;
    deciding.current = true;
    setBusy(decision);
    return request
      .send(
        decide({
          environmentId: props.environmentId,
          input: {
            threadId: props.botThreadId,
            proposalId: props.event.proposalId,
            decision,
            // The card shows that Update also saves the rule to shared memory.
            ...(props.event.forAllBots === true ? { sharedMemory: true } : {}),
          },
        }).then((result) => {
          if (result._tag === "Success")
            props.onDecided?.(
              result.value.status === "outdated"
                ? gt`Out of date: the instructions changed`
                : result.value.status === "applied"
                  ? gt({ context: "a Bot's instructions were changed" })`Updated`
                  : gt({ context: "a suggested change was put off" })`Not now`,
            );
          return result;
        }),
      )
      .finally(() => {
        deciding.current = false;
        setBusy(null);
      });
  };
  const lineClass = props.bare ? "font-sans text-base" : "font-mono text-xs";
  const status = proposal === undefined ? null : proposalStatus(proposal, gt);
  return (
    <Card bare={props.bare === true}>
      {props.bare ? (
        <Text accessibilityRole="header" className="px-1 font-t3-bold text-xl text-foreground">
          <T>Change its instructions?</T>
        </Text>
      ) : (
        <CardTitle icon="square.and.pencil">
          <T>
            Suggestion from <Var>{props.botName}</Var>
          </T>
        </CardTitle>
      )}
      {proposal?.removes === undefined ? null : (
        <Text className="font-sans text-sm font-medium text-danger-foreground">
          <T>
            Removes <Var>{proposal.removes.lines}</Var> of <Var>{proposal.removes.of}</Var> lines of
            its instructions.
          </T>
        </Text>
      )}
      {props.event.reason === "" ? null : (
        <Text
          className={cn("font-sans text-foreground", props.bare ? "px-1 text-base" : "text-sm")}
        >
          {props.event.reason}
        </Text>
      )}
      {props.event.corrections === undefined ? null : (
        <View className="gap-0.5">
          <Text className="font-sans text-xs text-foreground-muted">
            <T>What you said each time:</T>
          </Text>
          {nukoKeyedLines("said", props.event.corrections).map(({ key, line }) => (
            <Text key={key} selectable className="font-sans text-sm text-foreground italic">
              “{line}”
            </Text>
          ))}
        </View>
      )}
      {props.event.target === "voice" ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>A change to your voice profile, which every Bot follows when it writes for you.</T>
        </Text>
      ) : null}
      {props.event.forAllBots === true ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>A rule for every Bot: Update also saves it to shared memory.</T>
        </Text>
      ) : null}
      {proposal === undefined ? null : (
        // Every line Update would write, scrolled when long, so nothing applies unread.
        // A ScrollView takes no height from its content, so it gets the content's, up to the cap.
        <ScrollView
          nestedScrollEnabled
          accessibilityLabel={gt`Changes to its instructions`}
          style={{ height: Math.min(diffHeight ?? DIFF_MAX_HEIGHT, DIFF_MAX_HEIGHT) }}
          className={cn("rounded-xl", props.bare ? "bg-subtle" : "bg-screen")}
          contentContainerClassName="px-3 py-2"
          onContentSizeChange={(_width, height) => setDiffHeight(height)}
        >
          {nukoKeyedLines("removed", proposal.removed).map(({ key, line }) => (
            <Text
              key={key}
              selectable
              accessibilityLabel={gt`Removed: ${{ line }}`}
              className={cn(lineClass, "text-danger-foreground line-through")}
            >
              {line}
            </Text>
          ))}
          {nukoKeyedLines("added", proposal.added).map(({ key, line }) => (
            <Text
              key={key}
              selectable
              accessibilityLabel={gt`Added: ${{ line }}`}
              className={cn(lineClass, "text-adaptive-emerald-600-400")}
            >
              {line}
            </Text>
          ))}
        </ScrollView>
      )}
      {proposal?.clipped === true ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Shows the start of the change.</T>
        </Text>
      ) : null}
      {request.unknown ? (
        <UnknownOutcome />
      ) : proposal?.status === "open" ? (
        <View
          className={cn(
            props.bare ? "gap-2" : "flex-row flex-wrap items-center gap-2 pt-1",
            guard.dimmed,
          )}
        >
          <Button
            size={props.bare ? "default" : "compact"}
            fullWidth={props.bare === true}
            tone="primary"
            label={gt({ context: "apply a suggested change to a Bot's instructions" })`Update`}
            disabled={!canOperate || busy !== null}
            loading={busy === "update"}
            accessibilityHint={guard.hint}
            onPress={() => guard.press(() => answer("update"))}
          />
          <Button
            size={props.bare ? "default" : "compact"}
            fullWidth={props.bare === true}
            tone="secondary"
            label={gt`Not now`}
            disabled={!canOperate || busy !== null}
            loading={busy === "dismiss"}
            accessibilityHint={guard.hint}
            onPress={() => guard.press(() => answer("dismiss"))}
          />
        </View>
      ) : status === null ? null : (
        <Text className="font-sans text-xs text-foreground-muted">{status}</Text>
      )}
    </Card>
  );
}

/** A line in a Bot's chat for something it did, opening what it made or reached. */
export function NukoBotActionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: { readonly threadId: ThreadId; readonly name: string };
  readonly action: NukoBotAction;
}) {
  const gt = useGT();
  const openThread = useOpenBotThread();
  const { action, environmentId, bot } = props;
  const open = (threadId: ThreadId) => openThread(scopeThreadRef(environmentId, threadId));
  switch (action.kind) {
    case "routine":
      return action.action === "waiting" ? (
        <RoutineApprovalCard
          environmentId={environmentId}
          botThreadId={bot.threadId}
          event={action}
          onOpen={() =>
            nukoShowRoutine(scopeThreadRef(environmentId, bot.threadId), action.routineId)
          }
        />
      ) : (
        <RoutineLine
          event={action}
          onOpen={() =>
            nukoShowRoutine(scopeThreadRef(environmentId, bot.threadId), action.routineId)
          }
        />
      );
    case "handoff": {
      const label = gt`Asked ${{ name: action.name }}: ${{ text: action.text }}`;
      return (
        <ActionLine icon="arrow.right" label={label} onOpen={() => open(action.threadId)}>
          {label}
        </ActionLine>
      );
    }
    case "worker":
      return (
        <WorkerLine
          environmentId={environmentId}
          threadId={action.threadId}
          title={action.title}
          onOpen={() => open(action.threadId)}
        />
      );
    case "memory": {
      if (action.saveId !== undefined) {
        return (
          <MemoryCard environmentId={environmentId} botThreadId={bot.threadId} event={action} />
        );
      }
      const label =
        action.memory === "shared"
          ? gt`Saved to shared memory: ${{ text: action.text }}`
          : gt`Saved to memory: ${{ text: action.text }}`;
      return <MemoryLine label={label} />;
    }
    case "question":
      return (
        <NukoQuestionCard environmentId={environmentId} botThreadId={bot.threadId} event={action} />
      );
    case "instructions":
      return (
        <NukoProposalCard
          environmentId={environmentId}
          botThreadId={bot.threadId}
          botName={bot.name}
          event={action}
        />
      );
    case "approval_rule":
      return (
        <View>
          {action.approvals.map((approved) => (
            <NukoAutoApprovedLine
              key={`${approved.threadId}:${approved.ruleId}`}
              botRef={scopeThreadRef(environmentId, bot.threadId)}
              title={approved.title}
              ruleId={approved.ruleId}
              onOpenWorker={() => open(approved.threadId)}
            />
          ))}
        </View>
      );
  }
}

/** One line for a routine that ran in the Bot's own chat, once or several times in a row. */
export function NukoRoutineRunRow(props: {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly run: NukoRoutineRun;
}) {
  const gt = useGT();
  const locale = useLocale();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
  );
  const title = tasks.data?.tasks.find((task) => task.id === props.run.taskId)?.title;
  const name = title ?? gt({ context: "a routine whose name is not loaded" })`a routine`;
  const time = new Date(props.run.lastRunAt).toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const label =
    props.run.runs === 1
      ? gt({ context: "a Bot's routine ran" })`Ran ${{ name }}`
      : gt({
          context: "a Bot's routine ran several times in a row",
        })`Ran ${{ name }} ${{ count: props.run.runs }} times`;
  return (
    <ActionLine
      icon="calendar.badge.clock"
      label={`${label}, ${time}`}
      onOpen={() =>
        nukoShowRoutine(scopeThreadRef(props.environmentId, props.botThreadId), props.run.taskId)
      }
      end={
        <Text className="shrink-0 text-xs tabular-nums text-foreground-muted" numberOfLines={1}>
          {time}
        </Text>
      }
    >
      {label}
    </ActionLine>
  );
}
