import * as Schema from "effect/Schema";

export const DEFAULT_NUKO_BOX_MAX_LIVE = 12;
export const DEFAULT_NUKO_BOX_DAILY_SPEND_STOP_USD = 5;

export const NukoBoxMaxLive = Schema.Int.check(Schema.isGreaterThan(0));
export const NukoBoxDailySpendStopUsd = Schema.Finite.check(Schema.isGreaterThan(0));
