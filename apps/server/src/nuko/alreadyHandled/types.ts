import * as Schema from "effect/Schema";

export const UserActivitySource = Schema.Literals([
  "nuko",
  "t3_official",
  "codex_session",
  "claude_session",
]);
export type UserActivitySource = typeof UserActivitySource.Type;

export const UserActivityEntry = Schema.Struct({
  id: Schema.String,
  source: UserActivitySource,
  machine: Schema.String,
  environmentId: Schema.NullOr(Schema.String),
  link: Schema.NullOr(Schema.String),
  title: Schema.String,
  project: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.Array(Schema.String),
  model: Schema.NullOr(Schema.String),
  status: Schema.String,
  settled: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  firstUser: Schema.String,
  lastMsg: Schema.String,
});
export type UserActivityEntry = typeof UserActivityEntry.Type;

export const UserActivitySnapshot = Schema.Struct({
  machine: Schema.String,
  environmentId: Schema.NullOr(Schema.String),
  collectedAt: Schema.String,
  entries: Schema.Array(UserActivityEntry),
  truncated: Schema.Boolean,
});
export type UserActivitySnapshot = typeof UserActivitySnapshot.Type;

export interface MachineActivityStatus {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly reachable: boolean;
  readonly cached: boolean;
  readonly truncated: boolean;
  readonly collectedAt: string | null;
  readonly entryCount: number;
  readonly error: string | null;
}

export interface AggregatedUserActivity {
  readonly entries: ReadonlyArray<UserActivityEntry>;
  readonly machines: ReadonlyArray<MachineActivityStatus>;
  readonly unreachableMachines: ReadonlyArray<string>;
  readonly truncated: boolean;
}
