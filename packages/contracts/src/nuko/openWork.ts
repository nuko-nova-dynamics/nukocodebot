import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { nukoOwnerOr } from "./ownerValue.ts";

/**
 * Open items a Bot's config carries besides the ones whose report is overdue, which it always carries
 * (Dismiss and reports bound them); the server keeps the rest.
 */
export const NUKO_OPEN_WORK_SHOWN_MAX = 20;
/** Recently closed items it carries, so the owner sees what a Bot waived. */
export const NUKO_OPEN_WORK_CLOSED_SHOWN_MAX = 5;
const NUKO_OPEN_WORK_REASON_MAX_CHARS = 200;
const NUKO_OPEN_WORK_TITLE_MAX_CHARS = 120;
const NUKO_OPEN_WORK_MACHINE_MAX_CHARS = 80;

export const NukoOpenWorkDismissRound = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/**
 * Where an item stands. `ended`: the work stopped (completed, failed, interrupted or cancelled)
 * and the Bot has not told the owner the outcome yet. `closed`: closed without a report, with a
 * reason, shown for a while. Reported items leave the list.
 */
export const NukoOpenWorkState = Schema.Literals(["running", "needsInput", "ended", "closed"]);
export type NukoOpenWorkState = typeof NukoOpenWorkState.Type;

/** How the work ended. `unreadable`: its machine or thread can no longer be read. */
export const NukoOpenWorkOutcome = Schema.Literals([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "unreadable",
]);
export type NukoOpenWorkOutcome = typeof NukoOpenWorkOutcome.Type;

/**
 * One thread a Bot started or handed work to, which the Bot owes the owner a result for. Only the
 * server writes it.
 */
export const NukoOpenWorkItem = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(NUKO_OPEN_WORK_TITLE_MAX_CHARS)),
  threadId: ThreadId,
  /** The linked machine it runs on. Absent: the Bot's own machine. */
  environmentId: Schema.optional(EnvironmentId),
  /** That machine's name, when it is a linked one. */
  machine: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(NUKO_OPEN_WORK_MACHINE_MAX_CHARS)),
  ),
  state: NukoOpenWorkState,
  outcome: Schema.optional(NukoOpenWorkOutcome),
  startedAt: IsoDateTime,
  /** When it reached its current state. */
  changedAt: IsoDateTime,
  /** Running with no activity for a long time. */
  stalled: Schema.optional(Schema.Literal(true)),
  /** Ended long ago and still not reported: its report is overdue. It stays in the Bot's open work. */
  unreported: Schema.optional(Schema.Literal(true)),
  /** When its report became overdue. */
  listedAt: Schema.optional(IsoDateTime),
  /** An exact listed round this server can dismiss, absent on older servers and other rows. */
  dismissRound: Schema.optional(NukoOpenWorkDismissRound),
  /** For `closed`: why it needed no report, and who closed it. */
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(NUKO_OPEN_WORK_REASON_MAX_CHARS))),
  closedBy: Schema.optional(nukoOwnerOr(["bot"])),
});
export type NukoOpenWorkItem = typeof NukoOpenWorkItem.Type;

// No length check: a list one item longer than an older check allows must not break decoding.
export const NukoOpenWorkList = Schema.Array(NukoOpenWorkItem);

/** A closing reason that fits an item. */
export function nukoOpenWorkReason(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= NUKO_OPEN_WORK_REASON_MAX_CHARS) return line;
  return `${line.slice(0, NUKO_OPEN_WORK_REASON_MAX_CHARS - 1).trimEnd()}…`;
}

/** A title that fits an item: one line, cut at the limit. */
export function nukoOpenWorkTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= NUKO_OPEN_WORK_TITLE_MAX_CHARS) return line;
  return `${line.slice(0, NUKO_OPEN_WORK_TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

/** A machine name that fits an item. */
export function nukoOpenWorkMachine(label: string): string | undefined {
  const line = label.replace(/\s+/g, " ").trim();
  if (line === "") return undefined;
  return line.slice(0, NUKO_OPEN_WORK_MACHINE_MAX_CHARS).trimEnd();
}

/** The items a Bot is still waiting on: running or waiting for input. */
export const nukoWaitingOnCount = (items: ReadonlyArray<NukoOpenWorkItem> | undefined): number =>
  items?.filter((item) => item.state === "running" || item.state === "needsInput").length ?? 0;
