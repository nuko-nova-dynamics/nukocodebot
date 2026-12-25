import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { EnvironmentId } from "../baseSchemas.ts";
import { OrchestratorMcpFailure } from "../orchestratorMcp.ts";

import { type NukoBoxOption, type NukoBoxSize, NukoBoxSizeSchema } from "./boxOption.ts";

export * from "./boxOption.ts";

/** The size a `box` option asks for, or null for no box. */
export const nukoBoxSize = (option: NukoBoxOption | undefined): NukoBoxSize | null => {
  if (option === undefined || option === false) return null;
  if (option === true) return 4;
  return (option.size as NukoBoxSize | undefined) ?? 4;
};

/** `t3_thread_launch`'s description, naming `box` so a tool search for instabox finds it. */
export const nukoWithBoxDescription = (description: string) =>
  `${description} On instabox (only when the user asks): \`box\`.`;

/** What `t3_thread_launch` with `box` returns at once, before the box exists. */
export const NukoBoxLaunchPending = Schema.Struct({
  status: Schema.Literal("provisioning"),
  box: Schema.String,
  requestId: Schema.String,
  message: Schema.String,
  filedUnder: Schema.optional(Schema.String),
  orderUnnamed: Schema.optional(Schema.String),
});
export type NukoBoxLaunchPending = typeof NukoBoxLaunchPending.Type;

/** A launch's success, widened to the pending answer of a box launch. */
export const nukoBoxLaunchSuccess = <S extends Schema.Top>(launched: S) =>
  Schema.Union([launched, NukoBoxLaunchPending]);

/** Whether a launch answer is a box still being made. */
export const nukoIsBoxLaunchPending = (value: unknown): value is NukoBoxLaunchPending =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly status?: unknown }).status === "provisioning" &&
  typeof (value as { readonly requestId?: unknown }).requestId === "string";

/** A launch that came back as a box being made where only a thread can be used. */
export const nukoUnexpectedBoxLaunch = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The linked environment answered with a box still being made instead of a thread.",
  });

export const NUKO_BOX_WS_METHODS = {
  forEnvironment: "nuko.boxes.forEnvironment",
  switchesList: "nuko.boxes.switches.list",
  switchSet: "nuko.boxes.switches.set",
} as const;

/** A linked environment; every thread on a box's environment runs on that box. */
export const NukoBoxForEnvironmentInput = Schema.Struct({ environmentId: EnvironmentId });
export type NukoBoxForEnvironmentInput = typeof NukoBoxForEnvironmentInput.Type;

/** What a badge says about a box: starting, running, asleep (paused), deleting or deleted. */
export const NukoBoxBadgeState = Schema.Literals([
  "starting",
  "running",
  "asleep",
  "deleting",
  "deleted",
]);
export type NukoBoxBadgeState = typeof NukoBoxBadgeState.Type;

/** The box an environment is, from its owner's ledger and the box's recorded running time. */
export const NukoBoxSummary = Schema.Struct({
  box: Schema.String,
  vcpus: Schema.Number,
  memMib: Schema.Number,
  state: NukoBoxBadgeState,
  /** Dollars so far: running time plus disk while it existed. */
  costUsd: Schema.Number,
  /** Dollars an hour now: vCPUs, memory and disk while running, disk alone while asleep. */
  hourlyUsd: Schema.Number,
  /** When instabox was last asked about the box (epoch ms); null before the first look. */
  observedAt: Schema.NullOr(Schema.Number),
});
export type NukoBoxSummary = typeof NukoBoxSummary.Type;

export class NukoBoxError extends Schema.TaggedError<NukoBoxError>()("NukoBoxError", {
  message: Schema.String,
}) {}

/**
 * The instabox switch: while it is on for a thread or a project, the server gives every
 * `t3_thread_launch` and `delegate_task` from that thread, or into that project, a box even when
 * the agent did not ask; `box: false` overrides it once. A thread's switch beats its project's.
 */
export const NukoBoxSwitchScope = Schema.Literals(["thread", "project"]);
export type NukoBoxSwitchScope = typeof NukoBoxSwitchScope.Type;

export const NukoBoxSwitch = Schema.Struct({
  scope: NukoBoxSwitchScope,
  /** The thread or project id. */
  id: Schema.String,
  on: Schema.Boolean,
  /** vCPUs of the boxes it makes. */
  size: Schema.Int,
  /** Who set it: the user in the app, or the thread that called `t3_box_switch`. */
  setBy: Schema.String,
  setAt: Schema.String,
});
export type NukoBoxSwitch = typeof NukoBoxSwitch.Type;

export const NukoBoxSwitchSetInput = Schema.Struct({
  scope: NukoBoxSwitchScope,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  on: Schema.Boolean,
  size: Schema.optional(NukoBoxSizeSchema),
});
export type NukoBoxSwitchSetInput = typeof NukoBoxSwitchSetInput.Type;

export const NukoBoxSwitchesResult = Schema.Struct({ switches: Schema.Array(NukoBoxSwitch) });
export type NukoBoxSwitchesResult = typeof NukoBoxSwitchesResult.Type;

export class NukoBoxSwitchError extends Schema.TaggedError<NukoBoxSwitchError>()(
  "NukoBoxSwitchError",
  { message: Schema.String },
) {}

const switchError = Schema.Union([NukoBoxSwitchError, EnvironmentAuthorizationError]);

export const NUKO_BOX_RPCS = [
  Rpc.make(NUKO_BOX_WS_METHODS.forEnvironment, {
    payload: NukoBoxForEnvironmentInput,
    success: Schema.NullOr(NukoBoxSummary),
    error: Schema.Union([NukoBoxError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(NUKO_BOX_WS_METHODS.switchesList, {
    payload: Schema.Struct({}),
    success: NukoBoxSwitchesResult,
    error: switchError,
  }),
  Rpc.make(NUKO_BOX_WS_METHODS.switchSet, {
    payload: NukoBoxSwitchSetInput,
    success: NukoBoxSwitchesResult,
    error: switchError,
  }),
] as const;

export const NUKO_BOX_CLIENT_GUARDED_RPC_SCOPES = {
  [NUKO_BOX_WS_METHODS.switchSet]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_BOX_RPC_SCOPES = {
  [NUKO_BOX_WS_METHODS.forEnvironment]: AuthOrchestrationReadScope,
  [NUKO_BOX_WS_METHODS.switchesList]: AuthOrchestrationReadScope,
  ...NUKO_BOX_CLIENT_GUARDED_RPC_SCOPES,
} as const;

export const NUKO_BOX_RPC_AGGREGATES = {
  [NUKO_BOX_WS_METHODS.forEnvironment]: "nukoBoxes",
  [NUKO_BOX_WS_METHODS.switchesList]: "nukoBoxes",
  [NUKO_BOX_WS_METHODS.switchSet]: "nukoBoxes",
} as const;
