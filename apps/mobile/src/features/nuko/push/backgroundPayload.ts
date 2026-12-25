import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const silentPayload = Schema.Struct({
  notification: Schema.Null,
  aps: Schema.Struct({ "content-available": Schema.Literal(1) }),
  data: Schema.Struct({
    body: Schema.Struct({
      nukoPush: Schema.Literal(1),
      environmentId: EnvironmentId,
    }),
  }),
});

export function directPushBackgroundEnvironmentId(payload: unknown): EnvironmentId | null {
  return Schema.is(silentPayload)(payload) ? payload.data.body.environmentId : null;
}
