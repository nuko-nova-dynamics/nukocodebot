import {
  DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD,
  DEFAULT_NUKO_BOX_MAX_LIVE,
  NukoBoxDailySpendStopUsd,
  NukoBoxMaxLive,
} from "@t3tools/contracts/nuko/boxLimits";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { diskHourlyUsd, runningHourlyUsd } from "./cost.ts";
import type { InstaboxBox } from "./instabox.ts";
import { ownerWords } from "../owner.ts";
import type { BoxRow } from "./store.ts";

/** Live worker boxes in the org, from every device and Executor (one `ls --meta role=nuko-worker`). */
export const MAX_LIVE_BOXES = DEFAULT_NUKO_BOX_MAX_LIVE;

const envNumber = (raw: string | undefined): number => {
  const text = raw?.trim();
  return text === undefined || text === "" ? Number.NaN : Number(text);
};

const isMaxLive = Schema.is(NukoBoxMaxLive);
const isDailySpendStop = Schema.is(NukoBoxDailySpendStopUsd);

export const maxLiveBoxes = (
  env: Readonly<Record<string, string | undefined>>,
  setting: number = DEFAULT_NUKO_BOX_MAX_LIVE,
) => {
  const fromEnv = envNumber(env.NUKO_BOX_MAX_LIVE);
  if (isMaxLive(fromEnv)) return fromEnv;
  return isMaxLive(setting) ? setting : DEFAULT_NUKO_BOX_MAX_LIVE;
};
/** A box thread's box thread may have one; no deeper. */
export const MAX_BOX_DEPTH = 2;

/** The day's stop in dollars: `NUKO_BOX_DAILY_SPEND_USD` on the server, else the setting, else $5. */
export const dailySpendStopUsd = (
  env: Readonly<Record<string, string | undefined>>,
  setting: number = DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD,
) => {
  const fromEnv = envNumber(env.NUKO_BOX_DAILY_SPEND_USD);
  if (isDailySpendStop(fromEnv)) return fromEnv;
  return isDailySpendStop(setting) ? setting : DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD;
};

export interface BoxLimits {
  readonly maxLiveBoxes: number;
  readonly spendStopUsd: number;
}

export const boxLimits = (
  settings: { readonly nukoBoxMaxLive: number; readonly nukoBoxDailySpendStopUsd: number },
  env: Readonly<Record<string, string | undefined>>,
): BoxLimits => ({
  maxLiveBoxes: maxLiveBoxes(env, settings.nukoBoxMaxLive),
  spendStopUsd: dailySpendStopUsd(env, settings.nukoBoxDailySpendStopUsd),
});

/** A box's memory follows its vCPUs: 2 GiB each. */
export const boxSpec = (size: number) => ({ vcpus: size, memMib: size * 2048 });

/** Dollars an hour for a running Nuko box of `size` vCPUs, its disk included. */
export const hourlyCostUsd = (size: number) => {
  const shape = { vcpus: size, memMib: boxSpec(size).memMib };
  return runningHourlyUsd(shape) + diskHourlyUsd(shape);
};

/** Local midnight before `nowMs`, where the day's spend starts. */
export const dayStartMs = (nowMs: number) =>
  DateTime.toEpochMillis(
    DateTime.startOf(
      DateTime.makeZonedUnsafe(nowMs, { timeZone: DateTime.zoneMakeLocal() }),
      "day",
    ),
  );

/**
 * Spend of ledger boxes no observation has recorded yet: every hour a box existed since local
 * midnight, priced as running. That is an upper bound (a paused box costs only its disk), the safe
 * side for a stop; observed running intervals (`usage.ts`) replace it once the box is seen.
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
  readonly maxLiveBoxes: number;
  readonly depth: number;
  readonly spendTodayUsd: number;
  readonly spendStopUsd: number;
}): string | null => {
  if (input.depth > MAX_BOX_DEPTH)
    return `A box thread can start boxes only ${MAX_BOX_DEPTH} levels deep.`;
  if (input.liveBoxes >= input.maxLiveBoxes)
    return `The org already has ${input.liveBoxes} worker boxes (limit ${input.maxLiveBoxes}). Delete one first, or launch without a box.`;
  if (input.spendTodayUsd >= input.spendStopUsd)
    return `Today's box spend is $${input.spendTodayUsd.toFixed(2)}, at the $${input.spendStopUsd.toFixed(2)} daily stop. Ask ${ownerWords().name} to raise the Daily box spend stop setting, or launch without a box.`;
  return null;
};
