import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  formatRsiDelta,
  formatRsiPercent,
  summarizeRsiSnapshot,
} from "@t3tools/client-runtime/nuko/rsi";
import {
  nukoEndedWorkers,
  nukoWorkerFailureReason,
  nukoWorkerOutcome,
} from "@t3tools/client-runtime/nuko/worker-outcome";
import { noteSlugFromTitle } from "@t3tools/client-runtime/state/bot-files";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_FILE_MAX_CHARS,
  type BotAvatarChoice,
  type BotFilesReadResult,
  type BotNote,
  type BotNoteSummary,
} from "@t3tools/contracts/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { nukoWorkerToolsBatches } from "@t3tools/contracts/nuko/botTools";
import { type M, msg, T, useGT, useMessages } from "gt-react-native";
import { type Ref, useEffect, useState, type ReactNode } from "react";
import { type ScrollViewInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { groupedListInsets } from "../../components/ui/listMetrics";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetPane } from "../../components/ui/SheetPane";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { botFilesEnvironment } from "../../state/botFiles";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotRoutinesSection } from "../nuko/routines/BotRoutinesSection"; // nuko: routines
import { BotAvatarChooser } from "./BotAvatarChooser";
import { useBotBoard } from "./useBotBoard";
import { NukoBotChainSection } from "../nuko/NukoBotChainSection"; // nuko:
import { NukoBotGoalsSection } from "../nuko/NukoBotGoalsSection"; // nuko: the Bot's goals
import { NukoBotOpenWorkSection } from "../nuko/NukoBotOpenWorkSection"; // nuko: the Bot's work
import { NukoBotHomeSection } from "../nuko/NukoBotHomeSection"; // nuko: the Bot's home project
import { NukoBotBackupSection } from "../nuko/NukoBotBackupSection"; // nuko: the Bot's backup model
import { NukoBotProjectsSection } from "../nuko/NukoBotProjectsSection"; // nuko: the Bot's projects
import { NukoBotToolsSection } from "../nuko/NukoBotToolsSection"; // nuko: the Bot's own tools
import { NukoApprovalRulesSection } from "../nuko/approvalRules/NukoApprovalRules"; // nuko: approval rules
import { BotNotificationsSection } from "../nuko/notifications/BotNotificationsSection"; // nuko:
import { NukoBotProfile, useNukoBotDetailsFacts } from "../nuko/details/NukoBotProfile"; // nuko:
import { NukoBackGuardContext, useNukoBackGuardHolder } from "../nuko/details/backGuard"; // nuko:
import { NukoBotStandbySection } from "../nuko/standby/NukoBotStandbySection"; // nuko:
import { NukoBotRsiSection } from "../nuko/rsi/NukoBotRsiSection"; // nuko: RSI observability
import { NukoBotBehaviorRulesSection } from "../nuko/rsi/NukoBotBehaviorRulesSection"; // nuko:
import { NukoBotRsiObservatorySection } from "../nuko/rsi/NukoBotRsiObservatorySection"; // nuko:
import { rsiEnvironment } from "../nuko/rsi/state"; // nuko: RSI observability
import { nukoBotPageScrollRef, useNukoRoutineFocus } from "../nuko/routines/routineFocus"; // nuko:
import { useNukoWorkerTools } from "../nuko/workers/workerTools"; // nuko: the tools a Bot handed each worker

type OpenNote = { readonly kind: "new" } | { readonly kind: "note"; readonly slug: string };

function failureMessage(result: AtomCommandResult<unknown, unknown>, m: M): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  return errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred."));
}

function alertOnFailure(title: string, result: AtomCommandResult<unknown, unknown>, m: M) {
  const message = failureMessage(result, m);
  if (message !== null) Dialog.alert(title, message);
}

/** A Bot's panel: its avatar, worker muting, instructions, notes and workers. */
export function BotInspectorPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const [openNote, setOpenNote] = useState<OpenNote | null>(null);
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const files = useEnvironmentQuery(
    botFilesEnvironment.files({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId },
    }),
  );
  // The Bot writes its memory through its own tools during a turn, which bumps nothing this
  // query reads, so each finished turn asks again.
  const turnCompletedAt = bot?.latestRun?.completedAt ?? null;
  const refreshFiles = files.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads server files the Bot changed outside this client
  useEffect(() => {
    if (turnCompletedAt !== null) refreshFiles();
  }, [turnCompletedAt, refreshFiles]);

  if (bot?.botConfig == null) return null;
  if (openNote !== null) {
    return (
      <NoteEditorPane
        threadRef={props.threadRef}
        open={openNote}
        notes={files.data?.notes ?? []}
        takenNoteSlugs={files.data?.takenNoteSlugs}
        canWrite={canWrite}
        onClose={() => setOpenNote(null)}
      />
    );
  }
  return (
    <BotOverview
      bot={bot}
      threadRef={props.threadRef}
      files={files.data}
      filesError={files.error}
      canWrite={canWrite}
      onOpenNote={setOpenNote}
      onOpenThread={props.onOpenThread}
    />
  );
}

function PaneScroll({
  children,
  ref,
}: {
  readonly children: ReactNode;
  readonly ref?: Ref<ScrollViewInstance>;
}) {
  const insets = useSafeAreaInsets();
  return (
    <ScreenContent insetHorizontal>
      <NativeScrollView
        ref={ref}
        nestedScrollEnabled
        className="flex-1 bg-screen"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{
          ...groupedListInsets(true),
          paddingTop: 8,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        {children}
      </NativeScrollView>
    </ScreenContent>
  );
}

/** A page of the Bot's details beyond the overview. */
type DetailsPage =
  | "edit"
  | "goals"
  | "learning"
  | "behaviorRules" // nuko: RSI pages reached from Growth & learning
  | "observatory" // nuko:
  | "openWork"
  | "routines"
  | "computer"
  | "instructions"
  | "projects"
  | "approvalRules"
  | "notifications"
  | "workers";

function BotOverview(props: {
  readonly bot: EnvironmentThreadShell;
  readonly threadRef: ScopedThreadRef;
  readonly files: BotFilesReadResult | null;
  readonly filesError: string | null;
  readonly canWrite: boolean;
  readonly onOpenNote: (open: OpenNote) => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [page, setPage] = useState<DetailsPage | null>(null);
  // nuko: a routine being edited takes Back first, so a draft is not dropped silently.
  const backGuardRef = useNukoBackGuardHolder();
  // nuko: a routine's row in the chat opens this page on that routine.
  const focus = useNukoRoutineFocus(props.threadRef);
  const routineFocus = focus?.at ?? null;
  const [shownFocus, setShownFocus] = useState<number | null>(null);
  if (routineFocus !== null && routineFocus !== shownFocus) {
    setShownFocus(routineFocus);
    setPage(focus?.routineId === null ? null : "routines");
  }
  const setMuteChildren = useAtomCommand(threadEnvironment.setBotMuteChildren, {
    reportFailure: false,
  });
  const botConfig = props.bot.botConfig;
  // The work snapshot belongs only to this Bot; its standby copy is not a second list.
  const workConfig = nukoIsBot(props.bot) ? props.bot.botConfig : null;
  const work = workConfig?.openWork ?? [];
  const workHidden = workConfig?.openWorkHidden ?? 0;
  const board = useBotBoard(props.threadRef);
  const facts = useNukoBotDetailsFacts(props.bot, props.threadRef, board); // nuko:
  const rsi = useEnvironmentQuery(
    rsiEnvironment.live({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId },
    }),
  ); // nuko: RSI live snapshot
  const rsiSummary = summarizeRsiSnapshot(rsi.data);
  const notes = props.files === null ? null : props.files.notes.length;
  const openGoals = (botConfig?.goals ?? []).filter((goal) => goal.state === "open").length;
  const approvalRules = workConfig?.approvalRules?.length ?? 0; // nuko:

  if (page !== null) {
    const titles: Record<DetailsPage, string> = {
      edit: gt({ context: "title of the page that edits a Bot's look and place" })`Edit`,
      goals: gt`Goals`,
      learning: gt`Growth & learning`,
      behaviorRules: gt`Behavior rules`, // nuko:
      observatory: gt`Observatory`, // nuko:
      openWork: gt`Open work`,
      routines: gt`Routines`,
      computer: gt({ context: "the machine a Bot runs on" })`Computer`,
      instructions: gt`Instructions`,
      projects: gt`Projects`,
      approvalRules: gt`Approval rules`,
      notifications: gt`Notifications`,
      workers: gt`Workers`,
    };
    return (
      <SheetPane surface="screen">
        <AppBar
          title={titles[page]}
          onBack={() =>
            backGuardRef.current !== null
              ? backGuardRef.current()
              : // nuko: the RSI pages go back to Growth & learning.
                setPage(page === "behaviorRules" || page === "observatory" ? "learning" : null)
          }
          guardBack
        />
        <NukoBackGuardContext value={backGuardRef}>
          <PaneScroll
            key={page} /* nuko: each page opens at the top, Back to Growth & learning included */
            ref={
              page === "routines" ? nukoBotPageScrollRef(props.threadRef) : undefined
            } /* nuko: a chat row scrolls to a routine */
          >
            {page === "edit" ? (
              <>
                <AvatarPicker
                  threadRef={props.threadRef}
                  choice={botConfig?.avatar ?? null}
                  canWrite={props.canWrite}
                />
                {
                  // nuko:
                  <NukoBotChainSection threadRef={props.threadRef} canWrite={props.canWrite} />
                }
              </>
            ) : null}
            {page === "goals" ? (
              // nuko: the Bot's standing goals.
              <NukoBotGoalsSection threadRef={props.threadRef} canWrite={props.canWrite} />
            ) : null}
            {page === "learning" ? (
              // nuko: the Bot's recursive self-improvement observability and controls.
              <NukoBotRsiSection threadRef={props.threadRef} onOpenPage={setPage} />
            ) : null}
            {page === "behaviorRules" ? (
              // nuko: the Bot's behavior rules and the changes it proposes.
              <NukoBotBehaviorRulesSection threadRef={props.threadRef} />
            ) : null}
            {page === "observatory" ? (
              // nuko: the phone RSI Observatory.
              <NukoBotRsiObservatorySection threadRef={props.threadRef} />
            ) : null}
            {page === "openWork" ? (
              <NukoBotOpenWorkSection
                bot={props.bot}
                target={props.threadRef}
                items={work}
                hidden={workHidden}
              />
            ) : null}
            {page === "routines" ? (
              // nuko: the Bot's routines.
              <BotRoutinesSection botRef={props.threadRef} onOpenThread={props.onOpenThread} />
            ) : null}
            {page === "computer" ? (
              // nuko: the Bot's home and standby.
              <NukoBotStandbySection threadRef={props.threadRef} />
            ) : null}
            {page === "instructions" ? (
              props.files === null ? (
                <Text textRole="footnote" className="px-2 text-foreground-muted">
                  {props.filesError ?? <T>Loading…</T>}
                </Text>
              ) : (
                <>
                  <InstructionsSection
                    key={props.files.preferences}
                    threadRef={props.threadRef}
                    preferences={props.files.preferences}
                    canWrite={props.canWrite}
                  />
                  <NotesSection
                    notes={props.files.notes}
                    canWrite={props.canWrite}
                    onOpen={props.onOpenNote}
                  />
                </>
              )
            ) : null}
            {page === "projects" ? (
              // nuko: the Bot's home project and the projects it looks after.
              <>
                <NukoBotHomeSection threadRef={props.threadRef} canWrite={props.canWrite} />
                <NukoBotProjectsSection threadRef={props.threadRef} canWrite={props.canWrite} />
                <NukoBotToolsSection threadRef={props.threadRef} canWrite={props.canWrite} />
                <NukoBotBackupSection threadRef={props.threadRef} canWrite={props.canWrite} />
              </>
            ) : null}
            {page === "approvalRules" ? (
              // nuko: the owner's plain-English approval rules for the Bot's workers.
              <NukoApprovalRulesSection threadRef={props.threadRef} />
            ) : null}
            {page === "notifications" ? (
              <>
                {/* // nuko: what reaches the owner from the Bot. */}
                <BotNotificationsSection threadRef={props.threadRef} />
                <ListSection>
                  <ListToggleRow
                    label={gt`Mute worker updates`}
                    value={botConfig?.muteChildren ?? false}
                    disabled={!props.canWrite}
                    onValueChange={(muted) =>
                      void setMuteChildren({
                        environmentId: props.threadRef.environmentId,
                        input: { threadId: props.threadRef.threadId, botMuteChildren: muted },
                      }).then((result) => alertOnFailure(gt`Failed to update Bot`, result, m))
                    }
                  />
                </ListSection>
              </>
            ) : null}
            {page === "workers" ? (
              <WorkersSection botRef={props.threadRef} onOpen={props.onOpenThread} />
            ) : null}
          </PaneScroll>
        </NukoBackGuardContext>
      </SheetPane>
    );
  }

  const workers = board.needsYou.length + board.working.length + board.done.length;
  const rsiDetail =
    rsi.data === null
      ? undefined
      : rsiSummary.latestScore !== null
        ? rsiSummary.scoreDelta !== null && Math.round(rsiSummary.scoreDelta * 1000) !== 0
          ? `${formatRsiPercent(rsiSummary.latestScore)} (${formatRsiDelta(rsiSummary.scoreDelta, gt`no measurable change`)})`
          : formatRsiPercent(rsiSummary.latestScore)
        : rsiSummary.activeExperiments > 0
          ? gt`${{ count: rsiSummary.activeExperiments }} active`
          : rsiSummary.adopted > 0
            ? gt`${{ count: rsiSummary.adopted }} adopted`
            : rsiSummary.openWeaknesses > 0
              ? gt`${{ count: rsiSummary.openWeaknesses }} open`
              : !rsi.data.budget.autonomousEnabled
                ? gt`Paused`
                : undefined;
  const rsiBadge =
    rsiSummary.awaitingApproval > 0 ? (
      <View className="self-start rounded-full bg-warning px-2 py-0.5">
        <Text textRole="caption" className="font-t3-medium text-warning-foreground">
          {gt`${{ count: rsiSummary.awaitingApproval }} awaiting approval`}
        </Text>
      </View>
    ) : rsiSummary.needsAttention ? (
      <View className="self-start rounded-full bg-warning px-2 py-0.5">
        <Text textRole="caption" className="font-t3-medium text-warning-foreground">
          {gt`Needs review`}
        </Text>
      </View>
    ) : undefined;
  return (
    <SheetPane surface="screen">
      <AppBar title="" />
      <PaneScroll>
        {
          // nuko: the Bot's profile, then one row per part of it.
          <NukoBotProfile
            bot={props.bot}
            status={facts.status}
            canWrite={props.canWrite}
            onEdit={() => setPage("edit")}
          />
        }
        <ListSection>
          <ListRow
            icon="target"
            label={gt`Goals`}
            detail={openGoals === 0 ? undefined : String(openGoals)}
            onPress={() => setPage("goals")}
          />
          <ListRow
            icon="calendar.badge.clock"
            label={gt`Routines`}
            detail={
              facts.routinesOn === null
                ? undefined
                : gt({ context: "routines switched on" })`${{ count: facts.routinesOn }} on`
            }
            onPress={() => setPage("routines")}
          />
          <ListRow
            icon="brain"
            label={gt`Growth & learning`}
            detail={rsiDetail}
            meta={rsiBadge}
            onPress={() => setPage("learning")}
          />
          <ListRow
            icon="desktopcomputer"
            label={gt({ context: "the machine a Bot runs on" })`Computer`}
            detail={facts.computer}
            onPress={() => setPage("computer")}
          />
          {work.length > 0 || workHidden > 0 ? (
            <ListRow icon="list.number" label={gt`Open work`} onPress={() => setPage("openWork")} />
          ) : null}
          {workers === 0 ? null : (
            <ListRow
              icon="person.2"
              label={gt`Workers`}
              detail={String(workers)}
              onPress={() => setPage("workers")}
            />
          )}
        </ListSection>
        <ListSection title={gt({ context: "Bot details section" })`How it works`}>
          <ListRow
            icon="text.alignleft"
            label={gt`Instructions and notes`}
            detail={notes === null || notes === 0 ? undefined : gt`${{ count: notes }} notes`}
            onPress={() => setPage("instructions")}
          />
          <ListRow
            icon="folder"
            label={gt`Projects`}
            detail={facts.projects === 0 ? undefined : String(facts.projects)}
            onPress={() => setPage("projects")}
          />
          {workConfig === null ? null : (
            <ListRow
              icon="checkmark.shield"
              label={gt`Approval rules`}
              detail={approvalRules === 0 ? undefined : String(approvalRules)}
              onPress={() => setPage("approvalRules")}
            />
          )}
          <ListRow
            icon="bell.badge"
            label={gt`Notifications`}
            onPress={() => setPage("notifications")}
          />
        </ListSection>
      </PaneScroll>
    </SheetPane>
  );
}

function AvatarPicker(props: {
  readonly threadRef: ScopedThreadRef;
  readonly choice: BotAvatarChoice | null;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const setAvatar = useAtomCommand(threadEnvironment.setBotAvatar, { reportFailure: false });
  return (
    <ListSection title={gt`Avatar`}>
      <BotAvatarChooser
        threadId={props.threadRef.threadId}
        value={props.choice}
        disabled={!props.canWrite}
        onChange={(avatar) =>
          void setAvatar({
            environmentId: props.threadRef.environmentId,
            input: { threadId: props.threadRef.threadId, botAvatar: avatar },
          }).then((result) => alertOnFailure(gt`Failed to update Bot`, result, m))
        }
      />
    </ListSection>
  );
}

function InstructionsSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly preferences: string;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const write = useAtomCommand(botFilesEnvironment.writePreferences, { reportFailure: false });
  const [text, setText] = useState(props.preferences);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    const result = await write({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, contents: text },
    });
    setSaving(false);
    alertOnFailure(gt`Failed to save Bot instructions`, result, m);
  };
  return (
    <ListSection
      title={gt`Instructions`}
      trailing={
        props.canWrite && text !== props.preferences ? (
          <Button
            size="compact"
            tone="text"
            label={gt`Save`}
            loading={saving}
            onPress={() => void save()}
          />
        ) : undefined
      }
    >
      <TextInput
        multiline
        editable={props.canWrite && !saving}
        accessibilityLabel={gt`Instructions`}
        placeholder={gt`How you like the Bot to work.`}
        maxLength={BOT_FILE_MAX_CHARS}
        value={text}
        onChangeText={setText}
        className="min-h-24 rounded-none border-0 bg-transparent px-4 py-3"
        style={{ textAlignVertical: "top" }}
      />
    </ListSection>
  );
}

function NotesSection(props: {
  readonly notes: ReadonlyArray<BotNoteSummary>;
  readonly canWrite: boolean;
  readonly onOpen: (open: OpenNote) => void;
}) {
  const gt = useGT();
  return (
    <ListSection
      title={gt`Notes`}
      trailing={
        props.canWrite ? (
          <Button
            size="compact"
            tone="text"
            icon="plus"
            label={gt`New note`}
            onPress={() => props.onOpen({ kind: "new" })}
          />
        ) : undefined
      }
    >
      {props.notes.length === 0 ? (
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          <T>The Bot keeps its notes here.</T>
        </Text>
      ) : (
        props.notes.map((note) => (
          <ListRow
            key={note.slug}
            label={note.title}
            description={note.summary === "" ? undefined : note.summary}
            meta={
              <Text textRole="footnote" className="text-foreground-muted">
                <RelativeTime timestamp={note.updatedAt} />
              </Text>
            }
            onPress={() => props.onOpen({ kind: "note", slug: note.slug })}
          />
        ))
      )}
    </ListSection>
  );
}

const STATUS_DOT_CLASS = {
  needsYou: "bg-warning",
  working: "bg-primary",
  failed: "bg-danger-foreground",
  stopped: "bg-foreground-tertiary",
  finished: "bg-foreground-tertiary",
} as const;

function WorkersSection(props: {
  readonly botRef: ScopedThreadRef;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [doneOpen, setDoneOpen] = useState(false);
  const { needsYou, working, done } = useBotBoard(props.botRef);
  const ended = nukoEndedWorkers(done);
  if (needsYou.length + working.length + done.length === 0) return null;
  // nuko: rows on screen ask for what their workers were handed, a batch at a time.
  const rows = (entries: ReadonlyArray<WorkerEntry>) =>
    nukoWorkerToolsBatches(entries).map((batch) => (
      <WorkerRowsBatch
        key={batch[0]?.thread.id}
        botRef={props.botRef}
        rows={batch}
        onOpen={props.onOpen}
      />
    ));
  return (
    <ListSection title={gt`Workers`}>
      {rows([
        ...workerEntries("needsYou", needsYou),
        ...workerEntries("failed", ended.failed),
        ...workerEntries("working", working),
      ])}
      {ended.rest.length === 0 ? null : (
        <ListActionRow
          icon={doneOpen ? "chevron.down" : "chevron.right"}
          label={
            doneOpen
              ? gt({
                  context: "fold of worker threads that finished, failed or were stopped",
                })`Ended`
              : gt({
                  context: "fold of worker threads that finished, failed or were stopped",
                })`Ended (${{ count: ended.rest.length }})`
          }
          onPress={() => setDoneOpen(!doneOpen)}
        />
      )}
      {doneOpen
        ? rows(ended.rest.map((thread) => ({ thread, status: nukoWorkerOutcome(thread) })))
        : null}
    </ListSection>
  );
}

type WorkerEntry = {
  readonly thread: EnvironmentThreadShell;
  readonly status: keyof typeof STATUS_DOT_CLASS;
};

const workerEntries = (
  status: keyof typeof STATUS_DOT_CLASS,
  workers: ReadonlyArray<EnvironmentThreadShell>,
) => workers.map((thread): WorkerEntry => ({ thread, status }));

function WorkerRowsBatch(props: {
  readonly botRef: ScopedThreadRef;
  readonly rows: ReadonlyArray<WorkerEntry>;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  const handed = useNukoWorkerTools(
    props.botRef,
    props.rows.map((row) => row.thread),
  );
  return props.rows.map(({ thread, status }) => (
    <WorkerRow
      key={thread.id}
      thread={thread}
      status={status}
      onOpen={props.onOpen}
      handed={handed.get(thread.id)}
    />
  ));
}

function WorkerRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly status: keyof typeof STATUS_DOT_CLASS;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
  readonly handed?: ReadonlyArray<string> | undefined; // nuko:
}) {
  const gt = useGT();
  const project = useProject(scopeProjectRef(props.thread.environmentId, props.thread.projectId));
  const projectName = project?.isScratch ? gt`No project` : project?.title;
  const reason = nukoWorkerFailureReason(props.thread);
  const failed =
    props.status !== "failed"
      ? undefined
      : reason === null
        ? gt({ context: "a worker thread's status" })`Failed`
        : gt({ context: "a failed worker thread and why it failed" })`Failed: ${{ reason }}`;
  const tools =
    props.handed === undefined || props.handed.length === 0
      ? undefined
      : gt`Tools: ${{ names: props.handed.join(", ") }}`;
  const description = [failed, tools].filter((line) => line !== undefined).join("\n");
  return (
    <ListRow
      leading={<View className={cn("size-2 rounded-full", STATUS_DOT_CLASS[props.status])} />}
      label={props.thread.title}
      description={description === "" ? undefined : description}
      detail={projectName}
      onPress={() =>
        props.onOpen({ environmentId: props.thread.environmentId, threadId: props.thread.id })
      }
    />
  );
}

function NoteEditorPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly open: OpenNote;
  readonly notes: ReadonlyArray<BotNoteSummary>;
  readonly takenNoteSlugs?: ReadonlyArray<string> | undefined;
  readonly canWrite: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { open } = props;
  const note = useEnvironmentQuery(
    open.kind === "note"
      ? botFilesEnvironment.note({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId, slug: open.slug },
        })
      : null,
  );
  const title = open.kind === "new" ? gt`New note` : gt`Edit note`;
  if (open.kind === "note" && note.data === null) {
    return (
      <SheetPane surface="screen">
        <AppBar title={title} onBack={props.onClose} guardBack />
        <PaneScroll>
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {note.error ?? <T>Loading…</T>}
          </Text>
        </PaneScroll>
      </SheetPane>
    );
  }
  return (
    <NoteEditor
      key={open.kind === "note" ? open.slug : "new"}
      title={title}
      threadRef={props.threadRef}
      note={open.kind === "note" ? note.data : null}
      takenSlugs={
        new Set([...props.notes.map((entry) => entry.slug), ...(props.takenNoteSlugs ?? [])])
      }
      canWrite={props.canWrite}
      onClose={props.onClose}
    />
  );
}

function NoteEditor(props: {
  readonly title: string;
  readonly threadRef: ScopedThreadRef;
  readonly note: BotNote | null;
  readonly takenSlugs: ReadonlySet<string>;
  readonly canWrite: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const writeNote = useAtomCommand(botFilesEnvironment.writeNote, { reportFailure: false });
  const deleteNote = useAtomCommand(botFilesEnvironment.deleteNote, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(props.note?.title ?? "");
  const [summary, setSummary] = useState(props.note?.summary ?? "");
  const [body, setBody] = useState(props.note?.body ?? "");
  const readOnly = !props.canWrite;
  const finish = (result: AtomCommandResult<unknown, unknown>) => {
    setBusy(false);
    const message = failureMessage(result, m);
    setError(message);
    if (message === null) props.onClose();
  };
  const save = async () => {
    const trimmedTitle = title.trim();
    if (trimmedTitle === "") {
      setError(gt`Give the note a title.`);
      return;
    }
    setBusy(true);
    finish(
      await writeNote({
        environmentId: props.threadRef.environmentId,
        input: {
          threadId: props.threadRef.threadId,
          slug: props.note?.slug ?? noteSlugFromTitle(trimmedTitle, props.takenSlugs),
          title: trimmedTitle,
          summary: summary.trim(),
          body,
          ...(props.note?.until === undefined ? {} : { until: props.note.until }),
        },
      }),
    );
  };
  const remove = (note: BotNote) =>
    Dialog.confirm({
      title: gt`Delete note "${{ title: note.title }}"?`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => {
        setBusy(true);
        void deleteNote({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId, slug: note.slug },
        }).then(finish);
      },
    });
  const fieldClassName = "rounded-none border-0 bg-transparent px-4";
  return (
    <SheetPane surface="screen">
      <AppBar
        title={props.title}
        onBack={props.onClose}
        guardBack
        confirm={
          readOnly
            ? undefined
            : { label: gt`Save`, loading: busy, disabled: busy, onPress: () => void save() }
        }
      />
      <PaneScroll>
        <ListSection title={gt`Title`}>
          <TextInput
            accessibilityLabel={gt`Title`}
            editable={!readOnly && !busy}
            autoFocus={props.note === null}
            maxLength={120}
            value={title}
            onChangeText={setTitle}
            className={fieldClassName}
          />
        </ListSection>
        <ListSection title={gt`Summary`}>
          <TextInput
            accessibilityLabel={gt`Summary`}
            editable={!readOnly && !busy}
            maxLength={300}
            value={summary}
            onChangeText={setSummary}
            placeholder={gt`One line, so the Bot knows when to read it.`}
            className={fieldClassName}
          />
        </ListSection>
        <ListSection title={gt`Note`}>
          <TextInput
            multiline
            accessibilityLabel={gt`Note`}
            editable={!readOnly && !busy}
            maxLength={BOT_FILE_MAX_CHARS}
            value={body}
            onChangeText={setBody}
            className={cn(fieldClassName, "min-h-48 py-3")}
            style={{ textAlignVertical: "top" }}
          />
        </ListSection>
        {error === null ? null : (
          <Text selectable textRole="footnote" className="px-2 text-danger-foreground">
            {error}
          </Text>
        )}
        {readOnly || props.note === null ? null : (
          <ListSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Delete note`}
              disabled={busy}
              onPress={() => {
                if (props.note !== null) remove(props.note);
              }}
            />
          </ListSection>
        )}
      </PaneScroll>
    </SheetPane>
  );
}
