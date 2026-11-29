import * as Schema from "effect/Schema";

export const NukoUpdateRequest = Schema.Struct({
  id: Schema.String,
  targetVersion: Schema.String,
});

export const NukoActiveUpdate = Schema.Struct({
  ...NukoUpdateRequest.fields,
  startedAt: Schema.Number,
  step: Schema.optionalKey(Schema.String),
  stillRunning: Schema.optionalKey(Schema.Boolean),
});

export const NukoUpdateStatus = Schema.Struct({
  latestCommit: Schema.optionalKey(Schema.String),
  activeUpdate: Schema.optionalKey(NukoActiveUpdate),
});

export const NukoUpdateCapability = Schema.Struct({
  installedCommit: Schema.String,
  ...NukoUpdateStatus.fields,
});

export const NukoUpdateStatusEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("nukoUpdateTip"),
  payload: NukoUpdateStatus,
});
