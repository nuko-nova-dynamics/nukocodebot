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
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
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
        ? gt("High", { $context: "goal priority" })
        : goal.priority === "low"
          ? gt("Low", { $context: "goal priority" })
          : null
      : goal.state === "done"
        ? gt("Done", { $context: "goal state" })
        : gt("Dropped", { $context: "goal state" }),
    open && goal.due !== undefined
      ? goal.due < props.today
        ? gt("Overdue since {date}", { date: dueLabel(goal.due, props.today) })
        : gt("Due {date}", { date: dueLabel(goal.due, props.today) })
      : null,
    goal.setBy === "julio"
      ? gt("Set by you", { $context: "who set a Bot's goal" })
      : gt("Set by the Bot", { $context: "who set a Bot's goal" }),
  ].filter((part) => part !== null);
  const change = (state: NukoBotGoal["state"]) =>
    void props.save({ changeGoal: { id: goal.id, state, changedAt: new Date().toISOString() } });
  return (
    <ListRow
      icon={open ? "circle" : "checkmark.circle"}
      label={goal.text}
      description={details.join(" · ")}
      disabled={!props.canWrite}
      onPress={() =>
        Dialog.alert(goal.text, undefined, [
          open
            ? { text: gt("Mark done"), onPress: () => change("done") }
            : { text: gt("Reopen"), onPress: () => change("open") },
          {
            text: gt("Remove goal"),
            style: "destructive",
            onPress: () => void props.save({ removeGoal: goal.id }),
          },
          { text: m(msg("Cancel")), style: "cancel" },
        ])
      }
    />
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
          gt("Failed to update Bot"),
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
        title={gt("Goals")}
        {...(open.length === 0 && !adding
          ? { footer: gt("Lasting aims this Bot works toward until each is met.") }
          : {})}
      >
        {open.map((goal) => (
          <GoalRow key={goal.id} goal={goal} today={today} canWrite={props.canWrite} save={save} />
        ))}
        {adding ? (
          <>
            <TextInput
              autoFocus
              accessibilityLabel={gt("Goal")}
              placeholder={gt("Such as Keep the release notes current")}
              value={text}
              maxLength={NUKO_BOT_GOAL_TEXT_MAX_CHARS}
              onChangeText={changeText}
              editable={!saving}
              onSubmitEditing={() => add(false)}
              returnKeyType="done"
              submitBehavior="submit"
              className="rounded-none border-0 bg-transparent px-4 py-3"
            />
            <ActionRow icon="checkmark" label={gt("Done")} onPress={() => add(true)} />
          </>
        ) : props.canWrite ? (
          <ActionRow icon="plus" label={gt("Add a goal")} onPress={() => setAdding(true)} />
        ) : null}
      </ListSection>
      {settled.length === 0 ? null : (
        <ListSection title={gt("Done or dropped")}>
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
