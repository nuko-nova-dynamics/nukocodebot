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

export const nukoWorkerActivityFields = {
  /** Newest activity on the active run (turn item, message, or live command output); absent from older peers. */
  nukoLastActivityAt: Schema.optional(IsoDateTime),
  /** Latest turn item on the active run for stall diagnostics; absent from older peers. */
  nukoLastItem: Schema.optional(NukoWorkerLastItem),
  /** True while the active run awaits a declared background task or subagent; absent from older peers. */
  nukoAwaitingBackgroundWork: Schema.optional(Schema.Boolean),
};
