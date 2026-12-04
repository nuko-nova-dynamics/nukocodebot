import {
  type NukoBotNotifications,
  nukoNotifyDecision,
  type NukoQuestionsWaiting,
} from "@t3tools/contracts";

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

/**
 * The question cards that are news: per Bot, a newest open card created after the newest one
 * seen. Answering the newest card makes an older one the newest, which is not news, and cards
 * open when the list first arrives (`seen` empty) predate this app. Updates `seen`.
 */
export function nukoNewQuestionCards(
  waiting: ReadonlyArray<NukoQuestionsWaiting>,
  seen: Map<string, string>,
  first: boolean,
): ReadonlyArray<{
  readonly botThreadId: string;
  readonly card: NonNullable<NukoQuestionsWaiting["newest"]>;
}> {
  const news = [];
  for (const bot of waiting) {
    const card = bot.newest;
    if (card === null) continue;
    const before = seen.get(bot.threadId);
    if (before !== undefined && card.createdAt <= before) continue;
    seen.set(bot.threadId, card.createdAt);
    if (!first) news.push({ botThreadId: bot.threadId, card });
  }
  return news;
}

/** How a new question card is announced: as the Bot's Questions setting says, unless it is list-only. */
export const nukoQuestionCardNotifyLevel = (
  settings: NukoBotNotifications | null | undefined,
  card: NonNullable<NukoQuestionsWaiting["newest"]>,
  now: number,
) => nukoNotifyDecision({ settings, kind: "question", now, listOnly: card.listOnly === true });
