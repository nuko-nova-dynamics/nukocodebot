// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses host path.isAbsolute for local file-read path checks.
import * as NodePath from "node:path";

import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

/**
 * One call's text: the cut a worker's thread items already get, about 5,000 tokens, so a Bot's
 * context takes several parts in a turn and a 450 KB report takes about 23 calls.
 */
export const FILE_READ_MAX_BYTES = 20_000;
/** The widest UTF-8 character, so a part always advances by at least one. */
export const MIN_LIMIT_BYTES = 4;
export const DEFAULT_MAX_MATCHES = 50;
const MAX_MATCHES_CAP = 200;

export const FileReadParameters = Schema.Struct({
  path: TrimmedNonEmptyString.annotate({ description: "Absolute, or starting with ~." }),
  environmentId: Schema.optional(
    EnvironmentId.annotate({ description: "A linked machine. Omit for this one." }),
  ),
  offset: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Where to start: nextOffset from the previous part.",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: MIN_LIMIT_BYTES, maximum: FILE_READ_MAX_BYTES }),
    ).annotate({
      description: `Bytes to read, at most ${FILE_READ_MAX_BYTES}.`,
    }),
  ),
  tailBytes: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: MIN_LIMIT_BYTES, maximum: FILE_READ_MAX_BYTES }),
    ).annotate({
      description: `Read only the last N bytes of a text file (at most ${FILE_READ_MAX_BYTES}).`,
    }),
  ),
  startLine: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "1-indexed start line for targeted line reading.",
    }),
  ),
  endLine: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "1-indexed inclusive end line for targeted line reading.",
    }),
  ),
  pattern: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description:
        "Case-insensitive substring filter returning only matching numbered lines (after secret masking).",
    }),
  ),
  maxMatches: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_MATCHES_CAP })).annotate({
      description: `Max matching lines returned with pattern (default ${DEFAULT_MAX_MATCHES}, max ${MAX_MATCHES_CAP}).`,
    }),
  ),
});
export type FileReadInput = typeof FileReadParameters.Type;

const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC_ABSOLUTE_PATTERN = /^\\\\[^\\]+\\[^\\]+/u;

const isAbsoluteOrHomeForRemoteHost = (path: string): boolean =>
  path === "~" ||
  path.startsWith("~/") ||
  path.startsWith("~\\") ||
  path.startsWith("/") ||
  WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(path) ||
  WINDOWS_UNC_ABSOLUTE_PATTERN.test(path);

/** Validates host-independent read options (`offset`, `tailBytes`, line bounds, `pattern`). */
export const validateFileReadOptions = (input: FileReadInput): string | undefined => {
  const hasTargetedLineOrPattern =
    input.startLine !== undefined || input.endLine !== undefined || input.pattern !== undefined;
  if (input.offset !== undefined && (input.tailBytes !== undefined || hasTargetedLineOrPattern)) {
    return "Do not combine `offset` with `tailBytes`, `startLine`, `endLine`, or `pattern`.";
  }
  if (input.tailBytes !== undefined && hasTargetedLineOrPattern) {
    return "Do not combine `tailBytes` with `startLine`, `endLine`, or `pattern`.";
  }
  if (
    input.startLine !== undefined &&
    input.endLine !== undefined &&
    input.endLine < input.startLine
  ) {
    return "`endLine` must be greater than or equal to `startLine`.";
  }
  return undefined;
};

/** Validates file-read path and options, allowing Windows/POSIX remote paths for linked targets. */
export const validateFileReadParams = (
  input: FileReadInput,
  options?: { readonly allowRemotePathSyntax?: boolean | undefined },
): string | undefined => {
  const path = input.path;
  const pathOk =
    options?.allowRemotePathSyntax === true
      ? isAbsoluteOrHomeForRemoteHost(path)
      : path === "~" ||
        path.startsWith("~/") ||
        path.startsWith("~\\") ||
        NodePath.isAbsolute(path);
  if (!pathOk) {
    return "Give an absolute path, or one that starts with ~.";
  }
  return validateFileReadOptions(input);
};
