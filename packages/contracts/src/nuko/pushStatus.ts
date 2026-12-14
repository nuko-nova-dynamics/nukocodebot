import * as Schema from "effect/Schema";

export const NukoPushStatus = Schema.Struct({
  registered: Schema.Boolean,
  lastSucceededAt: Schema.NullOr(Schema.String),
  lastAppleError: Schema.NullOr(Schema.String),
});
export type NukoPushStatus = typeof NukoPushStatus.Type;
