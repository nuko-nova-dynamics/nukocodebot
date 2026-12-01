import { nukoIsBot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  applyNukoBotNotificationsChange,
  type NukoBotNotificationsChange,
  type NukoNotifyKind,
  nukoNotifyKindCanBeOff,
  type NukoNotifyLevel,
  nukoNotifyLevel,
  nukoUrgentAlerts,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";
import { Platform } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { m } from "../../../i18n/messages";
import { botFilesEnvironment } from "../../../state/botFiles";
import { useQuietThreadShell } from "../../../state/entities";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { formatTimeOfDay, MenuRow, PickerRow, timeOfDayDate } from "../routines/RoutineEditor";

const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const clockOf = (date: Date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

/** What reaches Julio from a Bot and how, on its page. */
export function BotNotificationsSection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const setChain = useAtomCommand(threadEnvironment.setNukoBotChain, { reportFailure: false });
  const [picker, setPicker] = useState<"start" | "end" | null>(null);
  // iOS's spinner reports every turn of the wheel, so its pick is saved when the picker closes.
  const [draft, setDraft] = useState<string | null>(null);
  if (!nukoIsBot(bot)) return null;
  const botConfig = bot.botConfig;
  const settings = botConfig.notifications;
  const save = (change: NukoBotNotificationsChange) =>
    void setChain({
      environmentId: props.threadRef.environmentId,
      input: {
        threadId: props.threadRef.threadId,
        nukoBotChain: { notifications: applyNukoBotNotificationsChange(settings, change) },
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      Dialog.alert(
        gt("Failed to update Bot"),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    });

  const levelLabels: Record<NukoNotifyLevel, string> = {
    notify: gt("Notify", { $context: "notification level: a notification and the Needs you list" }),
    list: gt("List only", { $context: "notification level: only the Needs you list" }),
    off: gt("Off", { $context: "notification level: neither a notification nor the list" }),
  };
  const kinds: Array<{ kind: NukoNotifyKind; label: string }> = [
    { kind: "message", label: gt("Messages") },
    { kind: "question", label: gt("Questions") },
    { kind: "approval", label: gt("Approvals") },
    { kind: "routine", label: gt("Routine approvals") },
    ...(botConfig.chief === true
      ? [{ kind: "failedNight" as const, label: gt("Failed nights") }]
      : []),
  ];
  const quiet = settings?.quietHours;
  const device = deviceTimeZone();
  const setClock = (edge: "start" | "end", value: string) => {
    if (quiet === undefined || value === quiet[edge]) return;
    const next = { ...quiet, [edge]: value };
    if (next.start !== next.end) save({ quietHours: next });
  };
  const togglePicker = (edge: "start" | "end") => {
    if (picker !== null && draft !== null) setClock(picker, draft);
    setDraft(null);
    setPicker(picker === edge ? null : edge);
  };

  return (
    <>
      <ListSection
        title={gt("Notifications")}
        footer={gt("Routine results reach you as the Bot's messages.")}
      >
        {kinds.map(({ kind, label }) => {
          const level = nukoNotifyLevel(settings, kind);
          return (
            <MenuRow
              key={kind}
              label={label}
              value={levelLabels[level]}
              disabled={!canWrite}
              actions={(["notify", "list", "off"] as const)
                .filter((option) => option !== "off" || nukoNotifyKindCanBeOff(kind))
                .map((option) => ({
                  id: option,
                  title: levelLabels[option],
                  state: option === level ? "on" : undefined,
                }))}
              onSelect={(id) => {
                if (id !== level && (id === "notify" || id === "list" || id === "off"))
                  save({ [kind]: id });
              }}
            />
          );
        })}
      </ListSection>
      <ListSection
        footer={gt(
          "Your decisions, replies you're waiting on, failures and messages the Bot marks urgent arrive as Time Sensitive. Failures and urgent messages also come through quiet hours.",
        )}
      >
        <ListToggleRow
          label={gt("Urgent alerts (Time Sensitive)")}
          value={nukoUrgentAlerts(settings)}
          disabled={!canWrite}
          onValueChange={(on) => save({ urgent: on ? null : false })}
        />
      </ListSection>
      <ListSection
        {...(quiet === undefined
          ? {}
          : {
              footer:
                quiet.timeZone === device
                  ? gt("In {zone}. Inside them, Notify works as List only.", {
                      zone: quiet.timeZone,
                    })
                  : gt(
                      "In {zone}, not this device's {device}. Inside them, Notify works as List only.",
                      { zone: quiet.timeZone, device },
                    ),
            })}
      >
        <ListToggleRow
          label={gt("Quiet hours")}
          value={quiet !== undefined}
          disabled={!canWrite}
          onValueChange={(on) =>
            save({ quietHours: on ? { start: "22:00", end: "07:00", timeZone: device } : null })
          }
        />
        {quiet === undefined
          ? null
          : (["start", "end"] as const).map((edge) => (
              <PickerRow
                key={edge}
                label={edge === "start" ? gt("Quiet hours start") : gt("Quiet hours end")}
                value={formatTimeOfDay(picker === edge && draft !== null ? draft : quiet[edge])}
                disabled={!canWrite}
                onPress={() => togglePicker(edge)}
              />
            ))}
        {quiet === undefined || picker === null ? null : (
          <DateTimePicker
            value={timeOfDayDate(draft ?? quiet[picker])}
            mode="time"
            display={Platform.OS === "ios" ? "spinner" : "default"}
            onDismiss={() => setPicker(null)}
            onValueChange={(_, selected) => {
              // Android shows a dialog that closes on pick; iOS stays inline.
              if (Platform.OS !== "android") return setDraft(clockOf(selected));
              setPicker(null);
              setClock(picker, clockOf(selected));
            }}
          />
        )}
        {quiet === undefined || quiet.timeZone === device || !canWrite ? null : (
          <PickerRow
            label={gt("Use {zone}", { zone: device })}
            value=""
            disabled={false}
            onPress={() => save({ quietHours: { ...quiet, timeZone: device } })}
          />
        )}
      </ListSection>
    </>
  );
}
