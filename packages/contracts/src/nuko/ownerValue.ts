import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/**
 * The value that meant the owner in data Nuko stored before it had an owner setting: event-log
 * payloads, state files, signed bundles. Readers take it as `"owner"`; nothing writes it.
 */
export const NUKO_LEGACY_OWNER_VALUE = "julio";

const LegacyOwner = Schema.Literal(NUKO_LEGACY_OWNER_VALUE).pipe(
  Schema.decodeTo(
    Schema.Literal("owner"),
    SchemaTransformation.transform({
      decode: () => "owner" as const,
      encode: () => NUKO_LEGACY_OWNER_VALUE,
    }),
  ),
);

/**
 * `"owner"` or one of `others`. A stored legacy value decodes as `"owner"`; encoding always
 * writes `"owner"`.
 */
export const nukoOwnerOr = <const Others extends ReadonlyArray<string>>(others: Others) =>
  Schema.Union([Schema.Literals(["owner", ...others] as const), LegacyOwner]);

/** A plain stored value with the legacy owner value read as `"owner"`. */
export const nukoReadOwnerValue = <A extends string>(value: A): A | "owner" =>
  value === NUKO_LEGACY_OWNER_VALUE ? "owner" : value;
