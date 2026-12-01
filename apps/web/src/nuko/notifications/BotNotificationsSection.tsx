import { nukoIsBot } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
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
import { T, useGT } from "gt-react";

import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import { InlineButton } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { botFilesEnvironment } from "~/state/botFiles";
import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What reaches Julio from a Bot and how, on its page. */
export function BotNotificationsSection(props: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useQuietThreadShell(props.threadRef);
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const setChain = useOrchestrationCommand(threadEnvironment.setNukoBotChain, {
    reportFailure: false,
  });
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
      toastManager.add({
        type: "error",
        title: gt("Failed to update Bot"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
      });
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
    if (quiet === undefined || !CLOCK.test(value) || value === quiet[edge]) return;
    const next = { ...quiet, [edge]: value };
    if (next.start !== next.end) save({ quietHours: next });
  };

  return (
    <ThreadDetailsSection headingId="bot-board-notifications" title={gt("Notifications")}>
      <div className="flex flex-col gap-3 px-2.5">
        {kinds.map(({ kind, label }) => {
          const level = nukoNotifyLevel(settings, kind);
          return (
            <div key={kind} className="flex items-center justify-between gap-3">
              <Label render={<span />}>{label}</Label>
              <Select
                value={level}
                disabled={!canWrite}
                onValueChange={(value) => {
                  if (value !== null && value !== level) save({ [kind]: value });
                }}
              >
                <SelectTrigger
                  aria-label={label}
                  size="compact"
                  variant="ghost"
                  className="w-auto shrink-0"
                >
                  <SelectValue>{levelLabels[level]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {(["notify", "list", "off"] as const)
                    .filter((option) => option !== "off" || nukoNotifyKindCanBeOff(kind))
                    .map((option) => (
                      <SelectItem key={option} value={option}>
                        {levelLabels[option]}
                      </SelectItem>
                    ))}
                </SelectPopup>
              </Select>
            </div>
          );
        })}
        <p className="text-muted-foreground text-xs">
          <T>Routine results reach you as the Bot's messages.</T>
        </p>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="nuko-bot-urgent-alerts">
              <T>Urgent alerts (Time Sensitive)</T>
            </Label>
            <Switch
              id="nuko-bot-urgent-alerts"
              size="sm"
              checked={nukoUrgentAlerts(settings)}
              disabled={!canWrite}
              onCheckedChange={(checked) => save({ urgent: checked ? null : false })}
            />
          </div>
          <p className="text-muted-foreground text-xs">
            <T>
              Your decisions, replies you're waiting on, failures and messages the Bot marks urgent
              arrive on iPhone as Time Sensitive. Failures and urgent messages also come through
              quiet hours.
            </T>
          </p>
        </div>
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="nuko-bot-quiet-hours">
            <T>Quiet hours</T>
          </Label>
          <Switch
            id="nuko-bot-quiet-hours"
            size="sm"
            checked={quiet !== undefined}
            disabled={!canWrite}
            onCheckedChange={(checked) =>
              save({
                quietHours: checked ? { start: "22:00", end: "07:00", timeZone: device } : null,
              })
            }
          />
        </div>
        {quiet === undefined ? null : (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <Input
                type="time"
                size="sm"
                aria-label={gt("Quiet hours start")}
                defaultValue={quiet.start}
                key={`start:${quiet.start}`}
                disabled={!canWrite}
                onBlur={(event) => setClock("start", event.target.value)}
              />
              <span className="text-muted-foreground text-xs">
                <T>to</T>
              </span>
              <Input
                type="time"
                size="sm"
                aria-label={gt("Quiet hours end")}
                defaultValue={quiet.end}
                key={`end:${quiet.end}`}
                disabled={!canWrite}
                onBlur={(event) => setClock("end", event.target.value)}
              />
            </div>
            <p className="text-muted-foreground text-xs">
              {gt("In {zone}. Inside them, Notify works as List only.", { zone: quiet.timeZone })}
              {quiet.timeZone === device || !canWrite ? null : (
                <>
                  {" "}
                  <InlineButton
                    tone="muted"
                    onClick={() => save({ quietHours: { ...quiet, timeZone: device } })}
                  >
                    {gt("Use {zone}", { zone: device })}
                  </InlineButton>
                </>
              )}
            </p>
          </div>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
