import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import type { MenuAction } from "@react-native-menu/menu";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  routinePauseWhenAwayDefault,
  routineSaveInput,
} from "@t3tools/client-runtime/nuko/routines";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Routine } from "@t3tools/contracts/nuko/routines";
import { T, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, TextInput as RNTextInput, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { Menu } from "../../../components/ui/Menu";
import { tryCopyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { cn } from "../../../lib/cn";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { readEnvironmentScope, usePreparedConnection } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { alertOnFailure } from "./routineFailure";
import {
  isPastOnce,
  scheduleFromTrigger,
  TRIGGER_KIND_LABELS,
  triggerDraftFor,
  type TriggerDraft,
  type TriggerKind,
} from "./routineTrigger";
import { routineEnvironment } from "./routinesState";
import { useNukoBackGuard } from "../details/backGuard";

const NO_PROJECT = "no-project";

export function timeOfDayDate(value: string): Date {
  const [hours, minutes] = value.split(":").map(Number);
  const time = new Date();
  time.setHours(
    Number.isInteger(hours) ? (hours ?? 9) : 9,
    Number.isInteger(minutes) ? (minutes ?? 0) : 0,
    0,
    0,
  );
  return time;
}

export function formatTimeOfDay(value: string): string {
  return timeOfDayDate(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function draftSignature(fields: {
  readonly title: string;
  readonly prompt: string;
  readonly trigger: TriggerDraft;
  readonly projectId: ProjectId | null;
}): string {
  const { kind, every, timeOfDay, runAt } = fields.trigger;
  return JSON.stringify([
    fields.title,
    fields.prompt,
    kind,
    every,
    timeOfDay,
    runAt,
    fields.projectId,
  ]);
}

/** Creates a routine, or changes one. Shown in place of the Routines rows. */
export function RoutineEditor(props: {
  readonly botRef: ScopedThreadRef;
  readonly routine: Routine | null;
  /** The routine being edited is gone, such as deleted on another device. */
  readonly missing: boolean;
  readonly timeZone: string | undefined;
  readonly canSave: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.botRef.environmentId;
  const task = props.routine?.task ?? null;
  const save = useAtomCommand(routineEnvironment.save, {
    label: "routine save",
    reportFailure: false,
  });
  const config = useEnvironmentServerConfig(environmentId);
  const preparedConnection = usePreparedConnection(environmentId);
  const allProjects = useProjects();
  const [initial] = useState(() => {
    const trigger = triggerDraftFor(task?.schedule ?? null, new Date());
    return {
      title: task?.title ?? "",
      prompt: task?.prompt ?? "",
      trigger,
      projectId: task?.projectId ?? null,
      pauseWhenAway: routinePauseWhenAwayDefault(props.routine, trigger.kind),
    };
  });
  const [title, setTitle] = useState(initial.title);
  const [prompt, setPrompt] = useState(initial.prompt);
  const [trigger, setTrigger] = useState(initial.trigger);
  const [projectId, setProjectId] = useState<ProjectId | null>(initial.projectId);
  const [pauseWhenAway, setPauseWhenAway] = useState(initial.pauseWhenAway);
  // Until the switch is touched it follows the trigger kind, and the save leaves the server's choice.
  const [pauseWhenAwayTouched, setPauseWhenAwayTouched] = useState(false);
  const [picker, setPicker] = useState<"time" | "date" | null>(null);
  const [saving, setSaving] = useState(false);

  const environmentProjects = allProjects.filter(
    (project) => project.environmentId === environmentId,
  );
  // A routine in No project runs in the scratch project, so the scratch project reads as No project.
  const isScratch = (id: ProjectId | null) =>
    id === null || environmentProjects.some((project) => project.id === id && project.isScratch);
  const choices = environmentProjects
    .filter(
      (project) => !project.isScratch && (project.archivedAt == null || project.id === projectId),
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const projectLabel = isScratch(projectId)
    ? gt`No project`
    : (choices.find((project) => project.id === projectId)?.title ?? gt`Unknown project`);
  const signature = (fields: typeof initial) =>
    draftSignature({ ...fields, projectId: isScratch(fields.projectId) ? null : fields.projectId });
  const changed =
    signature(initial) !== signature({ ...initial, title, prompt, trigger, projectId }) ||
    pauseWhenAway !== initial.pauseWhenAway;

  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const kinds = (Object.keys(TRIGGER_KIND_LABELS) as TriggerKind[]).filter(
    (kind) =>
      kind !== "webhook" || webhookDenial === undefined || trigger.original?.type === "webhook",
  );
  const readOnly = !props.canSave || props.missing;
  const editable = !readOnly && !saving;
  const zone = scheduleTimeZoneLabel(props.timeZone, task?.nextRunAt ?? null);
  const savedWebhook =
    trigger.kind === "webhook" && task?.schedule.type === "webhook" ? task.webhook : undefined;
  const webhook = savedWebhook
    ? webhookAddress(
        savedWebhook,
        preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
        m,
      )
    : null;
  const everyInvalid =
    (trigger.kind === "hours" || trigger.kind === "minutes") &&
    scheduleFromTrigger(trigger) === null;

  const close = () => {
    if (!changed || saving) {
      if (!saving) props.onClose();
      return;
    }
    Dialog.confirm({
      title: gt`Discard changes?`,
      message: gt`Your unsaved changes will be lost.`,
      confirmText: gt`Discard changes`,
      destructive: true,
      onConfirm: props.onClose,
    });
  };

  useNukoBackGuard(close); // The page's Back asks before dropping a draft, as Cancel does.

  const submit = async () => {
    if (readOnly || saving || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    const schedule = scheduleFromTrigger(trigger);
    if (!title.trim() || !prompt.trim() || schedule === null) {
      Dialog.alert(gt`Incomplete routine`, gt`Add a title, a prompt and a valid trigger.`);
      return;
    }
    if (isPastOnce(schedule)) {
      Dialog.alert(gt`Pick a later time`, gt`A routine that runs once needs a time in the future.`);
      return;
    }
    setSaving(true);
    const result = await save({
      environmentId,
      input: routineSaveInput({
        botThreadId: props.botRef.threadId,
        ...(task === null ? {} : { id: task.id }),
        draft: {
          title,
          prompt,
          enabled: task?.enabled ?? true,
          schedule,
          projectId,
          ...(pauseWhenAwayTouched ? { pauseWhenAway } : {}),
        },
        isScratch: isScratch(projectId),
      }),
    });
    setSaving(false);
    if (result._tag === "Failure") {
      alertOnFailure(gt`Could not save routine`, result);
      return;
    }
    props.onClose();
  };

  const setKind = (kind: TriggerKind) => {
    setPicker(null);
    setTrigger((current) => ({ ...current, kind }));
    if (!pauseWhenAwayTouched) setPauseWhenAway(routinePauseWhenAwayDefault(props.routine, kind));
  };
  const fieldClassName = "rounded-none border-0 bg-transparent px-4";

  return (
    <>
      <ListSection
        title={task === null ? gt`New routine` : gt`Edit routine`}
        trailing={
          <Button
            size="compact"
            tone="text"
            label={readOnly ? gt`Done` : gt`Cancel`}
            disabled={saving}
            onPress={close}
          />
        }
      >
        {props.missing ? (
          <Text textRole="footnote" className="p-4 text-danger-foreground">
            <T>This routine no longer exists.</T>
          </Text>
        ) : null}
        <TextInput
          accessibilityLabel={gt`Title`}
          placeholder={gt`Title`}
          editable={editable}
          autoFocus={task === null}
          maxLength={120}
          value={title}
          onChangeText={setTitle}
          className={fieldClassName}
        />
        <View className="mx-4 border-t border-separator" />
        <TextInput
          multiline
          accessibilityLabel={gt`Prompt`}
          placeholder={gt`What to check, and what is worth telling the Bot.`}
          editable={editable}
          value={prompt}
          onChangeText={setPrompt}
          className={cn(fieldClassName, "min-h-32 py-3")}
          style={{ textAlignVertical: "top" }}
        />
      </ListSection>

      <ListSection
        title={gt`When it runs`}
        footer={
          trigger.kind === "daily"
            ? zone === undefined
              ? gt`The time is in the environment's time zone.`
              : gt`The time is in ${{ zone }}, the environment's time zone.`
            : undefined
        }
      >
        <MenuRow
          label={gt`Runs`}
          value={m(TRIGGER_KIND_LABELS[trigger.kind])}
          disabled={!editable}
          actions={kinds.map((kind) => ({
            id: kind,
            title: m(TRIGGER_KIND_LABELS[kind]),
            state: kind === trigger.kind ? "on" : undefined,
          }))}
          onSelect={(id) => {
            const kind = kinds.find((entry) => entry === id);
            if (kind) setKind(kind);
          }}
        />
        {trigger.kind === "hours" || trigger.kind === "minutes" ? (
          <>
            <View className="min-h-14 flex-row items-center gap-3 border-t border-separator px-4 py-3">
              <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                {trigger.kind === "hours" ? gt`Hours between runs` : gt`Minutes between runs`}
              </Text>
              <RNTextInput
                accessibilityLabel={
                  trigger.kind === "hours" ? gt`Hours between runs` : gt`Minutes between runs`
                }
                keyboardType="number-pad"
                readOnly={!editable}
                value={trigger.every}
                onChangeText={(every) => setTrigger((current) => ({ ...current, every }))}
                textAlign="right"
                className="min-h-8 min-w-16 font-sans text-base text-foreground"
              />
            </View>
            {everyInvalid ? (
              <Text textRole="footnote" className="px-4 pb-3 text-danger-foreground">
                <T>Enter a whole number, 1 or more.</T>
              </Text>
            ) : null}
          </>
        ) : null}
        {trigger.kind === "daily" ? (
          <>
            <PickerRow
              label={gt({ context: "time of day" })`Time`}
              value={formatTimeOfDay(trigger.timeOfDay)}
              disabled={!editable}
              onPress={() => setPicker(picker === "time" ? null : "time")}
            />
            {picker === "time" ? (
              <DateTimePicker
                value={timeOfDayDate(trigger.timeOfDay)}
                mode="time"
                display={Platform.OS === "ios" ? "spinner" : "default"}
                onDismiss={() => setPicker(null)}
                onValueChange={(_, selected) => {
                  // Android shows a dialog that closes on pick; iOS stays inline.
                  if (Platform.OS === "android") setPicker(null);
                  const timeOfDay = `${String(selected.getHours()).padStart(2, "0")}:${String(selected.getMinutes()).padStart(2, "0")}`;
                  setTrigger((current) => ({ ...current, timeOfDay }));
                }}
              />
            ) : null}
            {trigger.original?.type === "fixed_time" &&
            trigger.original.weekdays !== undefined &&
            trigger.original.weekdays.length > 0 &&
            trigger.original.weekdays.length < 7 ? (
              <Text textRole="footnote" className="px-4 pb-3 text-foreground-muted">
                <T>This routine runs only on some days. Saving here keeps those days.</T>
              </Text>
            ) : null}
          </>
        ) : null}
        {trigger.kind === "once"
          ? (["date", "time"] as const).map((field) => {
              const runAt = new Date(trigger.runAt);
              return (
                <View key={field}>
                  <PickerRow
                    label={field === "date" ? gt`Date` : gt({ context: "time of day" })`Time`}
                    value={
                      field === "date"
                        ? runAt.toLocaleDateString([], {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })
                        : runAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                    }
                    disabled={!editable}
                    onPress={() => setPicker(picker === field ? null : field)}
                  />
                  {picker === field ? (
                    <DateTimePicker
                      value={runAt}
                      mode={field}
                      display={Platform.OS === "ios" ? "spinner" : "default"}
                      onDismiss={() => setPicker(null)}
                      onValueChange={(_, selected) => {
                        if (Platform.OS === "android") setPicker(null);
                        setTrigger((current) => ({ ...current, runAt: selected.toISOString() }));
                      }}
                    />
                  ) : null}
                </View>
              );
            })
          : null}
        {trigger.kind === "webhook" ? (
          <View className="gap-2 border-t border-separator px-4 py-3">
            {webhook === null ? (
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Save the routine to get its webhook URL.</T>
              </Text>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Copy webhook URL`}
                accessibilityHint={gt`Copies the URL to the clipboard`}
                disabled={!webhook.copyable}
                onPress={() => void tryCopyTextWithHaptic(webhook.address)}
                className="gap-1 active:opacity-70"
              >
                <View className="flex-row items-center gap-2">
                  <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                    {webhook.copyable ? gt`Webhook URL` : gt`Webhook path`}
                  </Text>
                  {webhook.copyable ? (
                    <SymbolView name="doc.on.doc" size={16} tintColorClassName="accent-icon" />
                  ) : null}
                </View>
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                  {webhook.address}
                </Text>
              </Pressable>
            )}
            {webhook?.note ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {webhook.note}
              </Text>
            ) : null}
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`The prompt can use ${{ body: "{{body.a.b}}" }}, ${{ headers: "{{headers.name}}" }} and ${{ query: "{{query.name}}" }} from the request.`}
            </Text>
            {webhookDenial === undefined ? null : (
              <Text textRole="footnote" className="text-danger-foreground">
                {webhookDenial}
              </Text>
            )}
          </View>
        ) : null}
      </ListSection>

      <ListSection title={gt`Project`}>
        <MenuRow
          label={gt`Runs in`}
          value={projectLabel}
          disabled={!editable}
          actions={[
            {
              id: NO_PROJECT,
              title: gt`No project`,
              state: isScratch(projectId) ? "on" : undefined,
            },
            ...choices.map((project) => ({
              id: project.id,
              title: project.title,
              state: project.id === projectId ? ("on" as const) : undefined,
            })),
          ]}
          onSelect={(id) => {
            if (id === NO_PROJECT) setProjectId(null);
            else {
              const project = choices.find((entry) => entry.id === id);
              if (project) setProjectId(project.id);
            }
          }}
        />
      </ListSection>

      <ListSection
        footer={gt`Pauses automatically when you have been away for 24 hours to avoid wasted spend. Leave off for urgent alerts, mail watchers, heartbeats, and nightly catch-up.`}
      >
        <ListToggleRow
          icon="pause"
          label={gt`Pause while away`}
          value={pauseWhenAway}
          disabled={!editable}
          onValueChange={(next) => {
            setPauseWhenAwayTouched(true);
            setPauseWhenAway(next);
          }}
        />
      </ListSection>

      {readOnly ? null : (
        <Button
          tone="primary"
          fullWidth
          loading={saving}
          label={task === null ? gt`Create routine` : gt`Save routine`}
          onPress={() => void submit()}
        />
      )}
    </>
  );
}

function RowContent(props: {
  readonly label: string;
  readonly value: string;
  readonly chevron: "chevron.down" | "chevron.right";
}): ReactNode {
  return (
    <>
      <Text textRole="body" className="text-foreground">
        {props.label}
      </Text>
      <Text
        textRole="footnote"
        className="min-w-0 flex-1 text-right text-foreground-muted"
        numberOfLines={1}
      >
        {props.value}
      </Text>
      <SymbolView
        name={props.chevron}
        size={14}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
    </>
  );
}

const ROW_CLASS = "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70";

export function MenuRow(props: {
  readonly label: string;
  readonly value: string;
  readonly actions: MenuAction[];
  readonly disabled: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const row = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      className={cn(ROW_CLASS, props.disabled && "opacity-45")}
    >
      <RowContent label={props.label} value={props.value} chevron="chevron.down" />
    </Pressable>
  );
  if (props.disabled) return row;
  return (
    <Menu
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      {row}
    </Menu>
  );
}

export function PickerRow(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(ROW_CLASS, "border-t border-separator", props.disabled && "opacity-45")}
    >
      <RowContent label={props.label} value={props.value} chevron="chevron.right" />
    </Pressable>
  );
}
