import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import { formatOwnerTime } from "../../dayReview/time.ts";
import { ownerWords } from "../../owner.ts";
import { listActiveControlRules, OFF_THE_RECORD } from "../controlRules.ts";
import { botDecidesOffTheRecord } from "./switch.ts";

const MOST_NAMED = 6;
const TWO_DAYS_MS = 48 * 3_600_000;

export const privateMomentsNote = (botThreadId: ThreadId, nowMs?: number): string | null => {
  if (!botDecidesOffTheRecord()) return null;
  const now = nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const moments = listActiveControlRules(botThreadId, { modes: ["withhold"], nowMs: now })
    .filter(
      ({ reason, createdAtMs }) => reason === OFF_THE_RECORD && createdAtMs > now - TWO_DAYS_MS,
    )
    .map(({ createdAtMs }) => createdAtMs)
    .toSorted((left, right) => right - left)
    .slice(0, MOST_NAMED)
    .map((at) => formatOwnerTime(DateTime.formatIso(DateTime.makeUnsafe(at))));
  return moments.length === 0
    ? null
    : `- Off the record: leave out what ${ownerWords().name} wrote at ${moments.join("; ")}, and your answers to it.`;
};
