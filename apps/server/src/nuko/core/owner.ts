import * as Schema from "effect/Schema";

import { coreMachine } from "./core.ts";

const Count = Schema.Int;

const OwnerMsg = Schema.Struct({
  id: Count,
  seq: Count,
  sender: Count,
  from: Schema.Literals(["Owner", "Card", "Chief", "Other"]),
  want: Schema.Literals(["Now", "Own", "Next", "Stop"]),
  place: Schema.Literals(["Waiting", "Opens", "Joins"]),
  held: Schema.Literals(["No", "Owner", "Other"]),
  fits: Schema.Boolean,
  stuck: Schema.Literals(["No", "Limit", "Blocked"]),
  clash: Schema.Literals(["No", "OwnersTurn", "OtherWork"]),
  group: Count,
  tries: Count,
});

export type OwnerMsg = typeof OwnerMsg.Type;

const OwnerState = Schema.Struct({
  bot: Schema.Boolean,
  resumes: Schema.Boolean,
  closed: Schema.Boolean,
  turn: Schema.Literals(["Idle", "Opening", "Running", "Closing", "Stopping", "Resuming"]),
  run: Count,
  stop: Schema.Literals(["No", "Owner", "Other", "Replace"]),
  takes: Schema.Literals(["Freely", "CutsTools", "Nothing"]),
  confirms: Schema.Boolean,
  asks: Schema.Boolean,
  mine: Schema.Boolean,
  approval: Schema.Boolean,
  owed: Schema.Literals(["No", "Yes", "Stopped"]),
  msgs: Schema.Array(OwnerMsg),
});

export type OwnerState = typeof OwnerState.Type;

const By = Schema.Literals(["Owner", "Other"]);

const OwnerEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Arrives"), msg: OwnerMsg }),
  Schema.Struct({ kind: Schema.Literal("Runs"), run: Count }),
  Schema.Struct({ kind: Schema.Literals(["Read", "Declined"]), id: Count, run: Count }),
  Schema.Struct({
    kind: Schema.Literal("Ended"),
    run: Count,
    how: Schema.Literals(["Completed", "Failed", "Limit", "Stopped"]),
    more: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("StopPressed"), run: Count, by: By }),
  Schema.Struct({ kind: Schema.Literal("SendNow"), id: Count, by: By }),
  Schema.Struct({ kind: Schema.Literal("Release"), by: By }),
  Schema.Struct({
    kind: Schema.Literals(["Restarted", "Resumed", "ResumeFailed", "Look"]),
  }),
  Schema.Struct({ kind: Schema.Literal("Answered"), fresh: Schema.Boolean }),
]);

export type OwnerEvent = typeof OwnerEvent.Type;

const OwnerAction = Schema.Struct({
  kind: Schema.Literals([
    "Start",
    "Join",
    "Wait",
    "Hold",
    "Free",
    "StopTurn",
    "Resume",
    "DropResume",
    "LookLater",
    "GiveUp",
    "OwnerStillWaits",
    "Refuse",
  ]),
  id: Count,
  why: Schema.Literals([
    "Nothing",
    "Starting",
    "Stopping",
    "Resuming",
    "Turn",
    "Owner",
    "Other",
    "Earlier",
    "Limit",
    "Blocked",
    "Closed",
    "Known",
    "Late",
  ]),
});

export type OwnerAction = typeof OwnerAction.Type;

const OwnerStep = Schema.Struct({
  state: OwnerState,
  waits: Schema.Boolean,
  actions: Schema.Array(OwnerAction),
});
export type OwnerStep = typeof OwnerStep.Type;

export const stepOwner = coreMachine(
  "core_owner",
  Schema.Struct({ state: OwnerState, event: OwnerEvent }),
  OwnerStep,
);
