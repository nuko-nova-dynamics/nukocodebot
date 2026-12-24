import * as Schema from "effect/Schema";
import { NonNegativeInt } from "../baseSchemas.ts";
import { nukoOwnerOr } from "./ownerValue.ts";

export const nukoWorkerReplyReadFields = {
  nukoWatchAfter: Schema.optional(NonNegativeInt),
};

export const nukoWorkerReplyFields = {
  nukoReplyOrigin: Schema.optional(nukoOwnerOr(["watcher"])),
  /** Whether that reply asks a question; absent from peers that predate it. */
  nukoReplyAsks: Schema.optional(Schema.Boolean),
  nukoReportedLast: Schema.optional(Schema.Literal(true)),
};
