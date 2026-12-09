import * as Schema from "effect/Schema";

/** vCPUs of a worker box: 2 for light work, 4 by default, 8 for builds. */
const NUKO_BOX_SIZES = [2, 4, 8] as const;
export type NukoBoxSize = (typeof NUKO_BOX_SIZES)[number];

export const nukoIsBoxSize = (size: unknown): size is NukoBoxSize =>
  (NUKO_BOX_SIZES as ReadonlyArray<unknown>).includes(size);

// An integer with a check, not a literal union: Gemini refuses enums that hold numbers.
export const NukoBoxSizeSchema = Schema.Int.check(
  Schema.makeFilter((size: number) => (nukoIsBoxSize(size) ? true : "A box size is 2, 4 or 8.")),
).annotate({ description: "vCPUs: 2, 4 (default) or 8." });

/**
 * `box` on `t3_thread_launch` and on `delegate_task`'s `target`: run the new thread on its own new
 * instabox box. Kept apart from `boxes.ts`, which imports `orchestratorMcp.ts`, so that file can
 * use it without an import cycle.
 */
export const NukoBoxOption = Schema.Union([
  Schema.Boolean,
  Schema.Struct({ size: Schema.optional(NukoBoxSizeSchema) }),
]).annotate({
  description:
    "Run it on its own new instabox box; only when the user asks. `{ size: 8 }` for builds, `{ size: 2 }` for light work, else `true`. `false`: not on a box, even with the instabox switch on. Omit `environmentId`. To keep using instaboxes for later work: `t3_box_switch`.",
});
export type NukoBoxOption = typeof NukoBoxOption.Type;
