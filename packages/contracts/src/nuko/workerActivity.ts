import * as Schema from "effect/Schema";

import { IsoDateTime } from "../baseSchemas.ts";
import { OrchestrationV2TurnItemStatus } from "../orchestrationV2.ts";

export const NukoWorkerLastItem = Schema.Struct({
  type: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  summary: Schema.optional(Schema.String),
  updatedAt: IsoDateTime,
});
export type NukoWorkerLastItem = typeof NukoWorkerLastItem.Type;

export const NukoWorkerToolOutcome = Schema.Struct({
  itemId: Schema.optional(Schema.String),
  toolName: Schema.String,
  normalizedArgsHash: Schema.String,
  failed: Schema.Boolean,
  errorCodeOrDigest: Schema.String,
  isWriteOrEdit: Schema.optional(Schema.Boolean),
  observedAtMs: Schema.optional(Schema.Number),
});
export type NukoWorkerToolOutcome = typeof NukoWorkerToolOutcome.Type;

export const nukoWorkerActivityFields = {
  /** Newest activity on the active run (turn item, message, or live command output); absent from older peers. */
  nukoLastActivityAt: Schema.optional(IsoDateTime),
  /** Latest turn item on the active run for stall diagnostics; absent from older peers. */
  nukoLastItem: Schema.optional(NukoWorkerLastItem),
  /** True while the active run awaits a declared background task or subagent; absent from older peers. */
  nukoAwaitingBackgroundWork: Schema.optional(Schema.Boolean),
  nukoCommandRunning: Schema.optional(Schema.Boolean),
  nukoLastTurnEndedAt: Schema.optional(IsoDateTime),
  nukoMergedPullRequests: Schema.optional(
    Schema.Array(Schema.Struct({ url: Schema.String, linkedAt: Schema.String })),
  ),
  /** Bounded, redacted recent settled tool outcomes for active livelock detection; opt-in for watch polls only. */
  nukoRecentToolOutcomes: Schema.optional(Schema.Array(NukoWorkerToolOutcome)),
};
