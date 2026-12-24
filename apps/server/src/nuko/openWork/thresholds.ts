/**
 * When open work and links wake a Bot or reach the owner. Change them here.
 *
 * `NUKO_OPEN_WORK_TIME_SCALE` divides every time below, for a manual test with two servers
 * (60 turns ten minutes into ten seconds). Never set it on a real server.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const scale = (() => {
  const value = Number(process.env.NUKO_OPEN_WORK_TIME_SCALE ?? "1");
  return Number.isFinite(value) && value >= 1 ? value : 1;
})();
const scaled = (ms: number) => Math.max(1_000, Math.round(ms / scale));

export const OPEN_WORK_THRESHOLDS = {
  /** An item that ended and was not reported wakes its Bot once, naming it. */
  unreportedWakeMs: scaled(10 * MINUTE),
  /** Still unreported this long after it ended: its report is overdue; it stays in the Bot's open work. */
  unreportedEscalateMs: scaled(60 * MINUTE),
  /** Running with no activity on its thread this long: it wakes its Bot once as stalled. */
  stalledMs: scaled(45 * MINUTE),
  awaitedWorkStalledMs: scaled(3 * HOUR),
  /** Active run with no new items, streaming output, or awaited background work this long: wakes its watching Bot once. */
  activeRunStalledMs: scaled(15 * MINUTE),
  /** Reported and closed items are kept this long, then pruned. */
  keepSettledMs: scaled(7 * DAY),
  /** At most this many settled items per Bot are kept, however recent. */
  keepSettledPerBot: 50,
  /** How often the server checks for due wakes. */
  sweepEveryMs: scaled(MINUTE),
  /** A link that ends within this time wakes the chief once. */
  linkExpiresSoonMs: scaled(3 * DAY),
  /** A linked machine unreachable this long wakes the chief once. */
  linkUnreachableMs: scaled(DAY),
  /** An ended linked item is checked for more work by its worker this long after it ended. */
  resumeCheckForMs: scaled(6 * HOUR),
  /** At most this many ended linked items are read in one check. */
  resumeReadsPerPass: 8,
  /** The longest wait before a peer that failed a read, or omits background work, is read again. */
  resumePeerBackoffMaxMs: scaled(HOUR),
  /** How often linked machines are probed for the chief. */
  linkProbeEveryMs: scaled(10 * MINUTE),
} as const;

export const awaitedWorkActivityAt = (lastStepAtMs: number, nowMs: number) =>
  Math.min(
    nowMs,
    lastStepAtMs + OPEN_WORK_THRESHOLDS.awaitedWorkStalledMs - OPEN_WORK_THRESHOLDS.stalledMs,
  );
