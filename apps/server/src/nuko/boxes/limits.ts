import * as DateTime from "effect/DateTime";

import type { InstaboxBox } from "./instabox.ts";
import type { BoxRow } from "./store.ts";

/** Live worker boxes in the org, from every device and Executor (one `ls --meta role=nuko-worker`). */
export const MAX_LIVE_BOXES = 12;
/** A box thread's box thread may have one; no deeper. */
const MAX_BOX_DEPTH = 2;
/** New boxes stop once the day's box spend passes this; running boxes go on. */
const DEFAULT_DAILY_SPEND_STOP_USD = 5;

/** The day's stop in dollars: `NUKO_BOX_DAILY_SPEND_USD` on the server, else $5. */
export const dailySpendStopUsd = (env: Readonly<Record<string, string | undefined>>) => {
  const value = Number(env.NUKO_BOX_DAILY_SPEND_USD);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DAILY_SPEND_STOP_USD;
};

// Pro prices (instabox.sh/docs/account/pricing): per vCPU-hour and GiB-hour while running, and
// the box's 40 GB disk while it exists, since the workspace is past its included disk.
const VCPU_HOUR_USD = 0.004;
const GIB_HOUR_USD = 0.00225;
const DISK_HOUR_USD = 0.0044;

/** A box's memory follows its vCPUs: 2 GiB each. */
export const boxSpec = (size: number) => ({ vcpus: size, memMib: size * 2048 });

/** Dollars an hour for a box of `size` vCPUs while it runs. */
export const hourlyCostUsd = (size: number) =>
  size * VCPU_HOUR_USD + size * 2 * GIB_HOUR_USD + DISK_HOUR_USD;

/** Local midnight before `nowMs`, where the day's spend starts. */
export const dayStartMs = (nowMs: number) =>
  DateTime.toEpochMillis(
    DateTime.startOf(
      DateTime.makeZonedUnsafe(nowMs, { timeZone: DateTime.zoneMakeLocal() }),
      "day",
    ),
  );

/**
 * The day's box spend from the ledger: every hour a box existed since local midnight, priced as
 * running. That is an upper bound (a paused box costs only its disk), which is the safe side for a
 * stop; the spend watcher's running intervals replace it later.
 */
export const daySpendUsd = (
  rows: ReadonlyArray<Pick<BoxRow, "size" | "created_at" | "ended_at" | "box_id">>,
  nowMs: number,
) => {
  const start = dayStartMs(nowMs);
  let total = 0;
  for (const row of rows) {
    if (row.box_id === null) continue;
    const from = Math.max(start, Date.parse(row.created_at));
    const to = Math.min(nowMs, row.ended_at === null ? nowMs : Date.parse(row.ended_at));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
    total += ((to - from) / 3_600_000) * hourlyCostUsd(row.size);
  }
  return total;
};

const GONE = new Set(["deleting", "deleted"]);

/** Worker boxes that still exist, whoever started them. */
export const liveBoxCount = (boxes: ReadonlyArray<Pick<InstaboxBox, "state">>) =>
  boxes.filter((box) => !GONE.has(box.state)).length;

/** Why a new box is refused, or null when the limits allow it. */
export const limitRefusal = (input: {
  readonly liveBoxes: number;
  readonly depth: number;
  readonly spendTodayUsd: number;
  readonly spendStopUsd: number;
}): string | null => {
  if (input.depth > MAX_BOX_DEPTH)
    return `A box thread can start boxes only ${MAX_BOX_DEPTH} levels deep.`;
  if (input.liveBoxes >= MAX_LIVE_BOXES)
    return `The org already has ${input.liveBoxes} worker boxes (limit ${MAX_LIVE_BOXES}). Delete one first, or launch without a box.`;
  if (input.spendTodayUsd >= input.spendStopUsd)
    return `Today's box spend is $${input.spendTodayUsd.toFixed(2)}, at the $${input.spendStopUsd.toFixed(2)} daily stop. Ask Julio to raise NUKO_BOX_DAILY_SPEND_USD, or launch without a box.`;
  return null;
};
