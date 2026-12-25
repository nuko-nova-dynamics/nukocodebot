import { nukoOwnerTimeZone } from "../owner.ts";

/** Every time rendered for a person is in the owner's time zone, labeled with its short name. */
const zoneFormatter = (zone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/**
 * A zone's short label: "ET" on America/New_York, else Intl's generic name ("PT", "Spain Time"),
 * or "local time" on a UTC server.
 */
const zoneLabel = (zone: string): string => {
  if (zone === "America/New_York") return "ET";
  if (/^(?:UTC|GMT|Etc\/)/u.test(zone)) return "local time";
  return (
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortGeneric" })
      .formatToParts(0)
      .find((part) => part.type === "timeZoneName")?.value ?? "local time"
  );
};

/** "Dec 10, 8:40 AM ET"; the input unchanged when it is not a time. */
const formatInZone = (iso: string, zone: string): string => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : `${zoneFormatter(zone).format(ms)} ${zoneLabel(zone)}`;
};

/**
 * "Dec 10, 8:40 AM ET" always: the wire format of fields named `*Et` (`updatedAtEt`,
 * `deliveredAtEt`), which existing clients read as Eastern. The name is kept for those callers.
 */
export const formatMiamiTime = (iso: string): string => formatInZone(iso, "America/New_York");

export const formatOwnerClockAndZone = (iso: string): string =>
  `${formatOwnerClock(Date.parse(iso))} ${zoneLabel(nukoOwnerTimeZone())}`;

/** "Dec 10, 8:40 AM PT" in the configured owner's time zone; the input unchanged when not a time. */
export const formatOwnerTime = (iso: string): string => formatInZone(iso, nukoOwnerTimeZone());

export const formatOwnerClock = (ms: number): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: nukoOwnerTimeZone(),
    hour: "numeric",
    minute: "2-digit",
  }).format(ms);

export const ownerDayKey = (iso: string): string => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: nukoOwnerTimeZone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
};

/**
 * A time written in UTC for a person: a clock time labeled UTC/GMT. ISO stamps ending in Z are
 * machine output (message metadata, logs), not a time given to a person. Returns the first match.
 */
export const findUtcTime = (text: string): string | null => {
  const match =
    /\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:[AaPp]\.?[Mm]\.?\s?)?(?:UTC|GMT)\b/u.exec(text) ??
    /\b(?:UTC|GMT)\s?\d{1,2}:\d{2}\b/u.exec(text);
  return match === null ? null : match[0];
};
