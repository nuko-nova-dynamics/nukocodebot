import * as Schema from "effect/Schema";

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
