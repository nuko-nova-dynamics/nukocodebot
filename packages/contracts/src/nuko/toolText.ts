import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * Trimmed, non-blank text whose length limit and description reach a tool's published JSON
 * Schema. A tool lists each parameter's encoded side, and `TrimmedNonEmptyString` encodes as a
 * bare string, so a limit or description added after it never reaches the model. Here both sit on
 * the encoded side; the limit counts the text as sent, before trimming.
 */
export const nukoToolText = (
  maxLength: number,
  annotations: { readonly description?: string } = {},
) =>
  Schema.String.check(Schema.isMaxLength(maxLength))
    .annotate(annotations)
    .pipe(Schema.decodeTo(TrimmedNonEmptyString));
