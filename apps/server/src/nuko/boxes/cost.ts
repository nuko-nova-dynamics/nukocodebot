/**
 * instabox Pro prices (instabox.sh/docs/account/pricing, read 2026-12-09): vCPUs and memory while
 * a box runs, billed by the second; disk while it exists, since the workspace is past its included
 * 200 GiB. A worker box's 40 GiB disk is $0.0044 an hour.
 */
const BOX_PRICES_USD = {
  vcpuHour: 0.004,
  memoryGibHour: 0.00225,
  diskGibHour: 0.00011,
} as const;

/** The disk of a box made from snapshot `nuko-worker`, for boxes whose listing has none. */
const WORKER_DISK_GIB = 40;

const HOUR_MS = 3_600_000;

export interface BoxShape {
  readonly vcpus: number;
  readonly memMib: number;
  readonly diskGib?: number;
}

/** Dollars an hour for the box's vCPUs and memory, paid only while it runs. */
export const runningHourlyUsd = (box: BoxShape) =>
  box.vcpus * BOX_PRICES_USD.vcpuHour + (box.memMib / 1024) * BOX_PRICES_USD.memoryGibHour;

/** Dollars an hour for the box's disk, paid while it exists, running or not. */
export const diskHourlyUsd = (box: BoxShape) =>
  (box.diskGib ?? WORKER_DISK_GIB) * BOX_PRICES_USD.diskGibHour;

/** `running hours * (vCPU and memory rate) + existing hours * disk rate`. */
export const boxCostUsd = (
  box: BoxShape,
  time: { readonly runningMs: number; readonly existingMs: number },
) =>
  (time.runningMs / HOUR_MS) * runningHourlyUsd(box) +
  (time.existingMs / HOUR_MS) * diskHourlyUsd(box);

/** How much of `[from, to)` falls inside `[windowFrom, windowTo)`, in milliseconds. */
export const overlapMs = (from: number, to: number, windowFrom: number, windowTo: number) =>
  Math.max(0, Math.min(to, windowTo) - Math.max(from, windowFrom));
