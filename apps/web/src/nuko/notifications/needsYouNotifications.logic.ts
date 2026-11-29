import { type NukoBotNotifications, nukoNotifyDecision } from "@t3tools/contracts";

interface ApprovalRow {
  readonly key: string;
  readonly since: string;
  readonly surfacedAt?: number;
  readonly bot: {
    readonly botConfig?: { readonly notifications?: NukoBotNotifications | undefined } | null;
  };
}

// Plenty for the approvals of one session; the oldest are forgotten first.
const ANNOUNCED_LIMIT = 1_000;

/**
 * The worker approval rows to notify about now. Each request is announced at most once, even if
 * its row goes and comes back; a row that became Julio's before this app started is not news; a
 * routine's run never alerts on its own, since its Bot tells Julio.
 */
export function nukoApprovalRowsToAnnounce<Row extends ApprovalRow>(
  rows: ReadonlyArray<Row>,
  input: {
    readonly announced: Set<string>;
    readonly startedAt: number;
    readonly now: number;
    readonly isRoutineRun: (row: Row) => boolean;
  },
): ReadonlyArray<Row> {
  const due: Array<Row> = [];
  for (const row of rows) {
    if (input.announced.has(row.key)) continue;
    input.announced.add(row.key);
    if (input.announced.size > ANNOUNCED_LIMIT) {
      const oldest = input.announced.values().next().value;
      if (oldest !== undefined) input.announced.delete(oldest);
    }
    if ((row.surfacedAt ?? Date.parse(row.since)) < input.startedAt) continue;
    if (input.isRoutineRun(row)) continue;
    const level = nukoNotifyDecision({
      settings: row.bot.botConfig?.notifications,
      kind: "approval",
      now: input.now,
    });
    if (level === "notify") due.push(row);
  }
  return due;
}
