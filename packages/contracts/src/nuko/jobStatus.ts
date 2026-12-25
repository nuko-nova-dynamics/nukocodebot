import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const NUKO_JOB_STATUS_SHOWN_MAX = 10;

export const NukoOrderName = Schema.optional(
  TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
).annotate({
  description:
    "Bots only: name of the owner's order this is part of, in plain words, max 45 characters. Same name for every worker of it.",
});

export const NukoOwnWork = Schema.Boolean.annotate({
  description: "Bots only: true if not part of the owner's order.",
});

export const NukoJobState = Schema.Literals([
  "running",
  "needsInput",
  "quiet",
  "waiting",
  "ended",
  "reported",
  "closed",
]).annotate({
  description:
    "running, shown as Working: a turn or background work is running, or ended less than 5 minutes ago. ended, shown as Waiting for the Bot: the workers ended with nothing running and the Bot has not reported it, shown at once. waiting: the order has open work, but nothing has been running for 5 minutes or more. reported, closed: no open work is left, and the last of it was reported to the owner or closed; shown at once and for 30 minutes. quiet: a turn is open without news for 45 minutes. needsInput: a worker waits for an answer.",
});
export type NukoJobState = typeof NukoJobState.Type;

export const NukoJob = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  state: NukoJobState,
  startedAt: IsoDateTime,
  movedAt: IsoDateTime,
  newsAt: Schema.optional(IsoDateTime),
  partsReady: Schema.optional(NonNegativeInt),
});
export type NukoJob = typeof NukoJob.Type;

export const NukoJobStatus = Schema.Struct({
  jobs: Schema.Array(NukoJob),
  more: Schema.optional(NonNegativeInt),
});
export type NukoJobStatus = typeof NukoJobStatus.Type;

export const NUKO_JOB_STATUS_OUTPUT_KEY = "nukoJobStatus";
