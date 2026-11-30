import * as Schema from "effect/Schema";
import { NonNegativeInt } from "../baseSchemas.ts";

export const nukoWorkerReplyReadFields = {
  nukoWatchAfter: Schema.optional(NonNegativeInt),
};

export const nukoWorkerReplyFields = {
  nukoReplyOrigin: Schema.optional(Schema.Literals(["watcher", "julio"])),
};
