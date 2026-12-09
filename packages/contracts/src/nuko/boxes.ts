import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "../auth.ts";
import { EnvironmentId } from "../baseSchemas.ts";
import { OrchestratorMcpFailure } from "../orchestratorMcp.ts";

/** vCPUs of a worker box: 2 for light work, 4 by default, 8 for builds. */
const NUKO_BOX_SIZES = [2, 4, 8] as const;
export type NukoBoxSize = (typeof NUKO_BOX_SIZES)[number];

// An integer with a check, not a literal union: Gemini refuses enums that hold numbers.
const NukoBoxSizeSchema = Schema.Int.check(
  Schema.makeFilter((size: number) =>
    (NUKO_BOX_SIZES as ReadonlyArray<number>).includes(size) ? true : "A box size is 2, 4 or 8.",
  ),
).annotate({ description: "vCPUs: 2, 4 (default) or 8." });

/** `t3_thread_launch`'s `box`: run the new thread on its own new instabox box. */
export const NukoBoxOption = Schema.Union([
  Schema.Boolean,
  Schema.Struct({ size: Schema.optional(NukoBoxSizeSchema) }),
]).annotate({
  description:
    "Run it on its own new instabox box; only when the user asks. `{ size: 8 }` for builds, `{ size: 2 }` for light work, else `true`. Omit `environmentId`.",
});
export type NukoBoxOption = typeof NukoBoxOption.Type;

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

export const NUKO_BOX_RPCS = [
  Rpc.make(NUKO_BOX_WS_METHODS.forEnvironment, {
    payload: NukoBoxForEnvironmentInput,
    success: Schema.NullOr(NukoBoxSummary),
    error: Schema.Union([NukoBoxError, EnvironmentAuthorizationError]),
  }),
] as const;

export const NUKO_BOX_RPC_SCOPES = {
  [NUKO_BOX_WS_METHODS.forEnvironment]: AuthOrchestrationReadScope,
} as const;

export const NUKO_BOX_RPC_AGGREGATES = {
  [NUKO_BOX_WS_METHODS.forEnvironment]: "nukoBoxes",
} as const;
