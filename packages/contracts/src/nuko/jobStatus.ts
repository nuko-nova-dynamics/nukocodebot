import * as Schema from "effect/Schema";

export const NukoOwnWork = Schema.Boolean.annotate({
  description: "Bots only: true if not part of the owner's order.",
});
