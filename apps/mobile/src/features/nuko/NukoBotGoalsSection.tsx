import type { MenuAction } from "@react-native-menu/menu";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  NUKO_BOT_GOAL_TEXT_MAX_CHARS,
  type NukoBotChainUpdate,
  type NukoBotGoal,
  nukoBotGoalsInOrder,
  nukoIsBot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { m } from "../../i18n/messages";
import { useNowMinuteMs } from "../../lib/clock";
import { uuidv4 } from "../../lib/uuid";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** A due day in the device's regional format, with the year only when it is not this year. */
const dueLabel = (due: string, today: string) =>
  new Date(`${due}T00:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(due.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
  });

const CLEAR_BLOCKER_PREFIX = "clear-blocker:";
const encodeClearBlockerAction = (revision: number, waitingOn: string) =>
  `${CLEAR_BLOCKER_PREFIX}${revision}|${waitingOn}`;
const decodeClearBlockerAction = (
  event: string,
): { readonly expectedRevision: number; readonly expectedWaitingOn: string } | null => {
  if (!event.startsWith(CLEAR_BLOCKER_PREFIX)) return null;
  const payload = event.slice(CLEAR_BLOCKER_PREFIX.length);
  const separator = payload.indexOf("|");
  if (separator === -1) return null;
  const revisionText = payload.slice(0, separator);
  if (!/^\d+$/.test(revisionText)) return null;
  return {
    expectedRevision: Number(revisionText),
    expectedWaitingOn: payload.slice(separator + 1),
  };
};

function GoalRow(props: {
  readonly goal: NukoBotGoal;
  readonly today: string;
  readonly canWrite: boolean;
  readonly save: (update: NukoBotChainUpdate) => Promise<boolean>;
}) {
  const gt = useGT();
  const { goal } = props;
  const open = goal.state === "open";
  const details = [
    open
      ? goal.priority === "high"
        ? gt({ context: "goal priority" })`High`
        : goal.priority === "low"
          ? gt({ context: "goal priority" })`Low`
          : null
      : goal.state === "done"
        ? gt({ context: "goal state" })`Done`
        : gt({ context: "goal state" })`Dropped`,
    open && goal.cadence === "active"
      ? gt({ context: "goal cadence" })`Active`
      : open && goal.cadence === "heartbeat"
        ? gt({ context: "goal cadence" })`Heartbeat`
        : null,
    open && goal.due !== undefined
      ? goal.due < props.today
        ? gt`Overdue since ${{ date: dueLabel(goal.due, props.today) }}`
        : gt`Due ${{ date: dueLabel(goal.due, props.today) }}`
      : null,
    open && goal.waitingOn !== undefined ? gt`Waiting on ${{ blocker: goal.waitingOn }}` : null,
    goal.criteria !== undefined ? gt`Criteria: ${{ criteria: goal.criteria }}` : null,
    goal.verifyCommand !== undefined ? gt`Verify: ${{ command: goal.verifyCommand }}` : null,
    goal.setBy === "julio"
      ? gt({ context: "who set a Bot's goal" })`Set by you`
      : gt({ context: "who set a Bot's goal" })`Set by the Bot`,
  ].filter((part) => part !== null);
  const change = (state: NukoBotGoal["state"]) =>
    void props.save({ changeGoal: { id: goal.id, state, changedAt: new Date().toISOString() } });
  const clearBlocker = (expectedRevision: number, expectedWaitingOn: string) =>
    void props.save({
      changeGoal: {
        id: goal.id,
        waitingOn: null,
        expectedWaitingOn,
        expectedRevision,
        changedAt: new Date().toISOString(),
      },
    });
  const actions: MenuAction[] = [
    ...(open && goal.waitingOn !== undefined
      ? [
          {
            id: encodeClearBlockerAction(goal.revision ?? 0, goal.waitingOn),
            title: gt`Clear blocker`,
          },
        ]
      : []),
    open ? { id: "done", title: gt`Mark done` } : { id: "open", title: gt`Reopen` },
    { id: "remove", title: gt`Remove goal`, attributes: { destructive: true } },
  ];
  const description = details.join(" · ");
  const row = (
    <View className="bg-grouped-card">
      <ListRowLayout
        icon={open ? "circle" : "checkmark.circle"}
        label={goal.text}
        description={description}
        disabled={!props.canWrite}
        accessory={
          props.canWrite ? (
            <SymbolView
              name="chevron.right"
              size={16}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
            />
          ) : undefined
        }
      />
    </View>
  );
  if (!props.canWrite) return row;
  return (
    <Menu
      key={`${goal.id}:${goal.revision ?? 0}:${goal.waitingOn ?? ""}`}
      title={goal.text}
      accessibilityLabel={[goal.text, description].filter(Boolean).join(", ")}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const clear = decodeClearBlockerAction(nativeEvent.event);
        if (clear !== null) {
          clearBlocker(clear.expectedRevision, clear.expectedWaitingOn);
        } else if (nativeEvent.event === "done") change("done");
        else if (nativeEvent.event === "open") change("open");
        else if (nativeEvent.event === "remove") void props.save({ removeGoal: goal.id });
      }}
    >
      {row}
    </Menu>
  );
}

function ActionRow(props: {
  readonly icon: "plus" | "checkmark";
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className="min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-3 active:opacity-70"
    >
      <SymbolView
        name={props.icon}
        size={18}
        tintColorClassName="accent-primary-text"
        type="monochrome"
      />
      <Text textRole="body" className="text-primary-text">
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * A Bot's standing goals on its page: add one, mark it done, reopen or remove it. Priority and
 * due dates show here; set them on the web page or by asking the Bot.
 */
export function NukoBotGoalsSection(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  // Two submits in one event batch see the old state, so the lock and the draft are refs too.
  const savingLock = useRef(false);
  const draft = useRef("");
  const changeText = (value: string) => {
    draft.current = value;
    setText(value);
  };
  const nowMs = useNowMinuteMs();
  const bot = shells.find(
    (shell) =>
      shell.environmentId === props.threadRef.environmentId &&
      shell.id === props.threadRef.threadId,
  );
  if (!nukoIsBot(bot)) return null;
  const goals = nukoBotGoalsInOrder(bot.botConfig.goals);
  const open = goals.filter((goal) => goal.state === "open");
  const settled = goals.filter((goal) => goal.state !== "open");
  const today = localDay(new Date(nowMs));

  /** Resolves true once the server took the change. */
  const save = (nukoBotChain: NukoBotChainUpdate) =>
    setChain({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, nukoBotChain },
    }).then((result) => {
      if (result._tag !== "Failure") return true;
      if (!isAtomCommandInterrupted(result))
        Dialog.alert(
          gt`Failed to update Bot`,
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        );
      return false;
    });
  // The draft stays until the server takes it, so a refused goal is not lost.
  const add = (thenClose: boolean) => {
    if (savingLock.current) return;
    const trimmed = draft.current.trim();
    if (trimmed === "") {
      if (thenClose) setAdding(false);
      return;
    }
    const at = new Date().toISOString();
    savingLock.current = true;
    setSaving(true);
    void save({
      addGoal: {
        id: uuidv4().slice(0, 8),
        text: trimmed,
        priority: "normal",
        state: "open",
        setBy: "julio",
        createdAt: at,
        changedAt: at,
      },
    }).then((saved) => {
      if (saved) changeText("");
      savingLock.current = false;
      setSaving(false);
      if (saved && thenClose) setAdding(false);
    });
  };
  return (
    <>
      <ListSection
        title={gt`Goals`}
        {...(open.length === 0 && !adding
          ? { footer: gt`Lasting aims this Bot works toward until each is met.` }
          : {})}
      >
        {open.map((goal) => (
          <GoalRow key={goal.id} goal={goal} today={today} canWrite={props.canWrite} save={save} />
        ))}
        {adding ? (
          <>
            <TextInput
              autoFocus
              accessibilityLabel={gt`Goal`}
              placeholder={gt`Such as Keep the release notes current`}
              value={text}
              maxLength={NUKO_BOT_GOAL_TEXT_MAX_CHARS}
              onChangeText={changeText}
              editable={!saving}
              onSubmitEditing={() => add(false)}
              returnKeyType="done"
              submitBehavior="submit"
              className="rounded-none border-0 bg-transparent px-4 py-3"
            />
            <ActionRow icon="checkmark" label={gt`Done`} onPress={() => add(true)} />
          </>
        ) : props.canWrite ? (
          <ActionRow icon="plus" label={gt`Add a goal`} onPress={() => setAdding(true)} />
        ) : null}
      </ListSection>
      {settled.length === 0 ? null : (
        <ListSection title={gt`Done or dropped`}>
          {settled.map((goal) => (
            <GoalRow
              key={goal.id}
              goal={goal}
              today={today}
              canWrite={props.canWrite}
              save={save}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}
