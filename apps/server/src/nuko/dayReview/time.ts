/** The owner is in Miami: every time the day review shows a person is Eastern time, labeled ET. */
const MIAMI = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** "Dec 10, 8:40 AM ET"; the input unchanged when it is not a time. */
export const formatMiamiTime = (iso: string): string => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : `${MIAMI.format(ms)} ET`;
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
