import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { ProviderApprovalOption } from "../providerPolicy.ts";

/**
 * What can reach the owner from a Bot, one per kind of row the needs-you list holds: a message from
 * the Bot (routine results arrive this way), a question, an approval it passed up, a routine
 * change waiting for his OK, and a failed night the chief reports.
 */
export type NukoNotifyKind = "message" | "question" | "approval" | "routine" | "failedNight";

/** `notify`: a notification and the list. `list`: the list only. `off`: neither. */
export const NukoNotifyLevel = Schema.Literals(["notify", "list", "off"]);
export type NukoNotifyLevel = typeof NukoNotifyLevel.Type;

/** Something waiting on the owner is never invisible, so these kinds stop at the list. */
export const NukoWaitingNotifyLevel = Schema.Literals(["notify", "list"]);

const isWaitingKind = (kind: NukoNotifyKind) =>
  kind === "question" || kind === "approval" || kind === "routine";

/** Whether `kind` can be turned off entirely. */
export const nukoNotifyKindCanBeOff = (kind: NukoNotifyKind) => !isWaitingKind(kind);

/** What a Bot with nothing stored does: what it did before these settings existed. */
const NUKO_NOTIFY_DEFAULTS: Readonly<Record<NukoNotifyKind, NukoNotifyLevel>> = {
  message: "notify",
  question: "notify",
  approval: "notify",
  // A routine change has always waited in the list without a notification.
  routine: "list",
  failedNight: "notify",
};

function isTimeZone(timeZone: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

const ClockTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));

/**
 * Local start and end, `HH:MM`, in an IANA time zone. An end before the start runs overnight.
 * The zone is checked when saved (`nukoNotificationsRefusal`), not on every decode.
 */
export const NukoQuietHours = Schema.Struct({
  start: ClockTime,
  end: ClockTime,
  timeZone: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type NukoQuietHours = typeof NukoQuietHours.Type;

/** A Bot's notification settings. Every field is optional; an absent one is its default. */
export const NukoBotNotifications = Schema.Struct({
  message: Schema.optional(NukoNotifyLevel),
  question: Schema.optional(NukoWaitingNotifyLevel),
  approval: Schema.optional(NukoWaitingNotifyLevel),
  routine: Schema.optional(NukoWaitingNotifyLevel),
  failedNight: Schema.optional(NukoNotifyLevel),
  /** Inside them, notify becomes list only. */
  quietHours: Schema.optional(NukoQuietHours),
  /** Off: no Time Sensitive alerts, and nothing breaks through quiet hours. Absent: on. */
  urgent: Schema.optional(Schema.Boolean),
});
export type NukoBotNotifications = typeof NukoBotNotifications.Type;

/** Whether a Bot may send Time Sensitive alerts and break through its quiet hours. */
export const nukoUrgentAlerts = (settings: NukoBotNotifications | null | undefined) =>
  settings?.urgent !== false;

/**
 * Why a Bot's message matters now: `urgent` when the Bot flagged it (`send_to_user` with
 * `urgent: true`), `reply` when it answers a message the owner wrote and is waiting on.
 */
export const NukoBotMessagePriority = Schema.Literals(["urgent", "reply"]);
export type NukoBotMessagePriority = typeof NukoBotMessagePriority.Type;

/** The level the owner chose for `kind`, or its default, never below the list for a waiting kind. */
export function nukoNotifyLevel(
  settings: NukoBotNotifications | null | undefined,
  kind: NukoNotifyKind,
): NukoNotifyLevel {
  const level = settings?.[kind] ?? NUKO_NOTIFY_DEFAULTS[kind];
  return level === "off" && isWaitingKind(kind) ? "list" : level;
}

const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** Whether `now` (epoch milliseconds) falls in the quiet hours. Equal start and end mean none. */
export function nukoInQuietHours(quietHours: NukoQuietHours | undefined, now: number): boolean {
  if (quietHours === undefined) return false;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: quietHours.timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
  } catch {
    return false;
  }
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  const minute = (part("hour") % 24) * 60 + part("minute");
  if (Number.isNaN(minute)) return false;
  const start = minutesOf(quietHours.start);
  const end = minutesOf(quietHours.end);
  if (start === end) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * How long a Bot has to answer or ask about its worker's approval before the approval reaches
 * The owner anyway, as when its wake failed or it is busy.
 */
export const NUKO_BOT_APPROVAL_GRACE_MS = 3 * 60_000;

export const nukoApprovalIsForPerson = (
  kind: string,
  item?: { readonly pushHooks?: unknown; readonly appName?: string | undefined },
) => kind === "mcp-elicitation" || item?.pushHooks !== undefined || Boolean(item?.appName);

export const nukoApprovalOffers = (
  options: ReadonlyArray<Pick<ProviderApprovalOption, "decision">> | undefined,
  decision: "accept" | "decline",
) => options === undefined || options.some((option) => option.decision === decision);

/**
 * When a worker's approval becomes the owner's (epoch milliseconds): at once when its Bot asked him or
 * it is meant for a person, otherwise once the grace period passes. Until then it is the Bot's.
 */
export function nukoApprovalSurfacesAt(input: {
  readonly asked: boolean;
  readonly forPerson: boolean;
  readonly createdAt: number;
}): number {
  return input.asked || input.forPerson
    ? Number.NEGATIVE_INFINITY
    : input.createdAt + NUKO_BOT_APPROVAL_GRACE_MS;
}

/**
 * Only a failure and what a Bot flags urgent break through its quiet hours, and only while urgent
 * alerts are on. They never raise a kind above the level the owner chose for it.
 */
export const nukoBreaksQuietHours = (input: {
  readonly settings: NukoBotNotifications | null | undefined;
  readonly kind: NukoNotifyKind;
  readonly urgent?: boolean;
}) => (input.kind === "failedNight" || input.urgent === true) && nukoUrgentAlerts(input.settings);

/**
 * Whether an event of `kind` from a Bot or its workers notifies the owner, only lists, or neither,
 * at `now` (epoch milliseconds). Every place that raises a notification for a Bot asks this. A
 * worker's approval passes `surfacesAt` (`nukoApprovalSurfacesAt`): before then it is the Bot's
 * to answer, so nothing reaches the owner.
 */
export function nukoNotifyDecision(input: {
  readonly settings: NukoBotNotifications | null | undefined;
  readonly kind: NukoNotifyKind;
  readonly now: number;
  readonly surfacesAt?: number;
  /** The item may go on the list but never raises a notification (`nukoBotMessageListOnly`). */
  readonly listOnly?: boolean;
  /** A Bot's message it flagged urgent (`nukoBotMessageUrgent`). */
  readonly urgent?: boolean;
}): NukoNotifyLevel {
  if (input.surfacesAt !== undefined && !(input.now >= input.surfacesAt)) return "off";
  const level = nukoNotifyLevel(input.settings, input.kind);
  return level === "notify" &&
    (input.listOnly === true ||
      (!nukoBreaksQuietHours(input) && nukoInQuietHours(input.settings?.quietHours, input.now)))
    ? "list"
    : level;
}

export type NukoInterruptionLevel = "active" | "time-sensitive";

/**
 * How an alert interrupts on iOS (APNs `interruption-level`) and where it ranks in the notification
 * summary (`relevance-score`, 0 to 1). Time Sensitive is for what needs the owner now: a failure, his
 * decision, or a message the Bot flagged urgent. A reply to his message ranks higher but can wait.
 * Focus can still hold it back with the iPhone's per-app Time Sensitive switch.
 */
export function nukoAlertInterruption(input: {
  readonly settings: NukoBotNotifications | null | undefined;
  readonly kind: NukoNotifyKind;
  readonly priority?: NukoBotMessagePriority | undefined;
}): { readonly level: NukoInterruptionLevel; readonly relevance: number } {
  const relevance =
    input.kind === "failedNight" || input.priority === "urgent"
      ? 1
      : input.kind === "approval" || input.kind === "question"
        ? 0.8
        : input.priority === "reply"
          ? 0.6
          : input.kind === "routine"
            ? 0.4
            : 0.2;
  const timeSensitive = relevance >= 0.8 && nukoUrgentAlerts(input.settings);
  return { level: timeSensitive ? "time-sensitive" : "active", relevance };
}

/** The parts of a Bot's config these settings read. */
export interface NukoNotifyBotConfig {
  readonly chief?: true | undefined;
  readonly messagedKind?: "failedNight" | undefined;
  readonly messagedListOnly?: true | undefined;
  readonly messagedPriority?: NukoBotMessagePriority | undefined;
  readonly notifications?: NukoBotNotifications | undefined;
}

/**
 * A Bot's last message raises no notification when a heartbeat started the turn, the owner did not
 * write into it, and the heartbeat did not say the owner is needed now: what a Bot raises on its own
 * waits on the list.
 * A message the Bot flagged urgent notifies anyway, unless the owner turned urgent alerts off.
 */
export function nukoBotMessageListOnly(botConfig: NukoNotifyBotConfig | null | undefined): boolean {
  return (
    botConfig?.messagedListOnly === true &&
    nukoBotMessageKind(botConfig) === "message" &&
    !nukoBotMessageUrgent(botConfig)
  );
}

export function nukoCardCameWithMessage(
  card: { readonly kind: string; readonly createdAt: DateTime.Utc } | null | undefined,
  turnStartedAt: DateTime.Utc | null | undefined,
  messagedAt: string | undefined,
): boolean {
  if (card == null || card.kind === "auth_refresh" || card.kind === "dynamic_tool_call")
    return false;
  if (turnStartedAt == null || messagedAt === undefined) return true;
  const startedAt = DateTime.toEpochMillis(turnStartedAt);
  return !(
    DateTime.toEpochMillis(card.createdAt) < startedAt && Date.parse(messagedAt) >= startedAt
  );
}

/** Whether a Bot's last message was flagged urgent and its settings let urgent alerts through. */
export function nukoBotMessageUrgent(botConfig: NukoNotifyBotConfig | null | undefined): boolean {
  return botConfig?.messagedPriority === "urgent" && nukoUrgentAlerts(botConfig.notifications);
}

/** A Bot's own message is a failed night when the chief sent it from a failed-night wake. */
export function nukoBotMessageKind(
  botConfig: NukoNotifyBotConfig | null | undefined,
): "message" | "failedNight" {
  return botConfig?.chief === true && botConfig.messagedKind === "failedNight"
    ? "failedNight"
    : "message";
}

/** Why settings cannot be saved, or null when they can. */
export function nukoNotificationsRefusal(
  settings: NukoBotNotifications | null | undefined,
): string | null {
  const quietHours = settings?.quietHours;
  if (quietHours === undefined) return null;
  if (!isTimeZone(quietHours.timeZone))
    return `${quietHours.timeZone} is not a time zone. Use an IANA name such as America/New_York.`;
  if (quietHours.start === quietHours.end) return "Quiet hours need a different start and end.";
  return null;
}

/** Settings after a change: absent fields stay, `null` resets one to its default. */
export type NukoBotNotificationsChange = {
  readonly [K in keyof NukoBotNotifications]?: NukoBotNotifications[K] | null;
};

export function applyNukoBotNotificationsChange(
  settings: NukoBotNotifications | null | undefined,
  change: NukoBotNotificationsChange,
): NukoBotNotifications | null {
  const next: Record<string, unknown> = { ...settings };
  for (const [key, value] of Object.entries(change)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return Object.keys(next).length === 0 ? null : (next as NukoBotNotifications);
}
