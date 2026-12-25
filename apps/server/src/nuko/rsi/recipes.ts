// oxlint-disable effecttsgo/node-builtin-import -- Uses node:os and node:path for refused-path checks and canonical hashing.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NukoRsiError,
  type RsiRecipeStatus,
  type RsiRecipeSummary,
} from "@t3tools/contracts/nuko/rsi";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { FileReadParameters, validateFileReadParams } from "../fileRead/params.ts";
import { refusedPathReason } from "../fileRead/refusedPaths.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import {
  type AvoidedWorkMeasurementMode,
  computeCanonicalJsonHash,
  disablePreCheckBindingsForRecipe,
  encodeRsiJson,
  ensureRsiTables,
  hasShadowRejectionForVersion,
  type LaunchRoutineDefinitionPayload,
  listEnabledRoutinePreCheckShadowWatches,
  parseRsiJsonObject,
  readRoutineDefinitionHash,
  readRoutineTrailingAverageCost,
  readShadowPromotionEvaluation,
  reconcilePendingRoutinePreCheckSnapshots,
  recordAvoidedWorkRow,
  recordPendingRoutinePreCheckSnapshot,
  recordPendingRoutineShadowPrediction,
  resolveLaunchRoutineDefinitionHash,
} from "./store.ts";

export type RecipeStepKind =
  | "bot_memory_read"
  | "knowledge_search"
  | "file_read"
  | "project_snapshot";

export type RecipeParamType = "string" | "number" | "boolean" | "string_array";

export interface RecipeParamSchemaField {
  readonly type: RecipeParamType;
  readonly required?: boolean | undefined;
  readonly default?: string | number | boolean | ReadonlyArray<string> | undefined;
  readonly maxLength?: number | undefined;
}

export type RecipeParamsSchema = Readonly<Record<string, RecipeParamSchemaField>>;

export type RecipeThresholdOp = "lt" | "lte" | "gt" | "gte" | "eq" | "neq";

export type RecipePreCheckPredicate =
  | {
      readonly kind: "digest_unchanged";
      readonly stepIds?: ReadonlyArray<string> | undefined;
    }
  | {
      readonly kind: "empty";
      readonly stepId: string;
      readonly path?: string | undefined;
    }
  | {
      readonly kind: "threshold";
      readonly stepId: string;
      readonly path?: string | undefined;
      readonly op: RecipeThresholdOp;
      readonly value: number;
      readonly metric?: "value" | "length" | undefined;
    }
  | {
      readonly kind: "all_match";
      readonly predicates: ReadonlyArray<RecipePreCheckPredicate>;
    }
  | {
      readonly kind: "any_match";
      readonly predicates: ReadonlyArray<RecipePreCheckPredicate>;
    };

export interface RecipePreCheckSpec {
  readonly skipWhen: RecipePreCheckPredicate;
  readonly skipReason?: string | undefined;
}

export interface RecipeStepSpec {
  readonly id: string;
  readonly kind: RecipeStepKind;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly project?: ReadonlyArray<string> | undefined;
  readonly filterContains?: string | undefined;
  readonly maxChars?: number | undefined;
}

export interface RecipeSpec {
  readonly version?: 1 | 2 | undefined;
  readonly paramsSchema?: RecipeParamsSchema | undefined;
  readonly steps: ReadonlyArray<RecipeStepSpec>;
  readonly expectedStepIds?: ReadonlyArray<string> | undefined;
  readonly preCheck?: RecipePreCheckSpec | undefined;
}

export interface RecipeStepExecutor {
  readonly executeStep: (
    botThreadId: ThreadId,
    step: RecipeStepSpec,
  ) => Effect.Effect<unknown, NukoRsiError>;
}

const VALID_STEP_KINDS: ReadonlySet<string> = new Set<RecipeStepKind>([
  "bot_memory_read",
  "knowledge_search",
  "file_read",
  "project_snapshot",
]);
const VALID_PARAM_TYPES: ReadonlySet<string> = new Set<RecipeParamType>([
  "string",
  "number",
  "boolean",
  "string_array",
]);
const VALID_THRESHOLD_OPS: ReadonlySet<string> = new Set<RecipeThresholdOp>([
  "lt",
  "lte",
  "gt",
  "gte",
  "eq",
  "neq",
]);
const STEP_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/u;
const PARAM_NAME_PATTERN = /^[a-zA-Z0-9_]{1,40}$/u;
const PARAM_TEMPLATE_EXACT_PATTERN = /^\{\{param\.([a-zA-Z0-9_]{1,40})\}\}$/u;
const PARAM_TEMPLATE_GLOBAL_PATTERN = /\{\{param\.([a-zA-Z0-9_]{1,40})\}\}/gu;
const MAX_STEPS = 8;
const MAX_PARAMS = 12;
const DEFAULT_PARAM_MAX_LENGTH = 512;
const MAX_PARAM_MAX_LENGTH = 2_048;
const MAX_PARAM_ARRAY_ITEMS = 32;
const MAX_PREDICATE_DEPTH = 4;
const MAX_PREDICATE_NODES = 24;
const DEFAULT_PRECHECK_TIMEOUT_MS = 5_000;
const DEFAULT_STEP_MAX_CHARS = 2_000;
const MAX_STEP_MAX_CHARS = 4_000;
const MAX_TOTAL_OUTPUT_CHARS = 12_000;
const MAX_REDACTION_DEPTH = 6;
const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);
const TEST_PASSED_SUMMARY = "Fixture dry-run passed.";

const decodeFileReadParamsSync = Schema.decodeUnknownOption(FileReadParameters);

const makeId = (prefix: string) =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map((uuid) => `${prefix}-${uuid.replaceAll("-", "").slice(0, 12)}`),
  );

const canonicalSnapshotHash = (value: unknown): string => computeCanonicalJsonHash(value);

/** Deterministic SHA-256 digest of any JSON-serializable state value after key sorting. */
export const computeRecipeStateDigest = (value: unknown): string => canonicalSnapshotHash(value);

const maskValueSecrets = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return maskSecretsIn(value).text;
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (depth >= MAX_REDACTION_DEPTH) {
    return "[omitted: max redaction depth exceeded]";
  }
  if (Array.isArray(value)) return value.map((item) => maskValueSecrets(item, depth + 1));
  if (typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (RESERVED_OBJECT_KEYS.has(key)) continue;
      out[key] = maskValueSecrets((value as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  }
  return "[omitted: unsupported value]";
};

const parseSafeDotPath = (dotPath: string): ReadonlyArray<string> | null => {
  const segments = dotPath
    .split(".")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (RESERVED_OBJECT_KEYS.has(segment)) return null;
  }
  return segments;
};

const ARRAY_INDEX_SEGMENT_PATTERN = /^(?:0|[1-9]\d*)$/u;

const readDotPath = (value: unknown, dotPath: string): unknown => {
  const segments = parseSafeDotPath(dotPath);
  if (segments === null) return undefined;
  // Support flat projected keys (e.g. step.project = ["health.failures"] -> { "health.failures": 0 })
  // consistently alongside nested object traversal ({ health: { failures: 0 } }).
  const normalizedKey = segments.join(".");
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !RESERVED_OBJECT_KEYS.has(normalizedKey) &&
    Object.prototype.hasOwnProperty.call(value, normalizedKey)
  ) {
    return (value as Record<string, unknown>)[normalizedKey];
  }
  let cursor: unknown = value;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      if (!ARRAY_INDEX_SEGMENT_PATTERN.test(segment)) return undefined;
      const idx = Number(segment);
      if (!Number.isSafeInteger(idx) || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else if (typeof cursor === "object") {
      const obj = cursor as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(obj, segment)) {
        cursor = obj[segment];
      } else {
        let matchedPrefix = false;
        for (let end = segments.length; end > i + 1; end -= 1) {
          const compound = segments.slice(i, end).join(".");
          if (
            !RESERVED_OBJECT_KEYS.has(compound) &&
            Object.prototype.hasOwnProperty.call(obj, compound)
          ) {
            cursor = obj[compound];
            i = end - 1;
            matchedPrefix = true;
            break;
          }
        }
        if (!matchedPrefix) return undefined;
      }
    } else {
      return undefined;
    }
  }
  return cursor;
};

const applyProjectionAndFilter = (
  raw: unknown,
  step: RecipeStepSpec,
): { readonly value: unknown; readonly missingProjections: ReadonlyArray<string> } => {
  let value = maskValueSecrets(raw);
  const missingProjections: Array<string> = [];

  if (step.project !== undefined && step.project.length > 0) {
    const projected = Object.create(null) as Record<string, unknown>;
    for (const path of step.project) {
      if (RESERVED_OBJECT_KEYS.has(path) || parseSafeDotPath(path) === null) continue;
      const hit = readDotPath(value, path);
      if (hit !== undefined) {
        projected[path] = hit;
      } else {
        missingProjections.push(`${step.id}.${path}`);
      }
    }
    value = projected;
  }

  const needle = step.filterContains?.trim().toLowerCase();
  if (needle !== undefined && needle.length > 0) {
    if (Array.isArray(value)) {
      value = value.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
    } else if (typeof value === "string") {
      value = value
        .split(/\r?\n/u)
        .filter((line) => line.toLowerCase().includes(needle))
        .join("\n");
    } else if (value !== null && typeof value === "object") {
      const filtered = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(value as Record<string, unknown>)) {
        if (RESERVED_OBJECT_KEYS.has(k)) continue;
        const v = (value as Record<string, unknown>)[k];
        if (Array.isArray(v)) {
          filtered[k] = v.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
        } else if (
          k.toLowerCase().includes(needle) ||
          JSON.stringify(v).toLowerCase().includes(needle)
        ) {
          filtered[k] = v;
        }
      }
      value = filtered;
    }
  }

  return { value, missingProjections };
};

const fitTruncatedPreview = (serialized: string, maxSerializedChars: number): unknown => {
  const minimal = { truncated: true, totalChars: serialized.length };
  if (JSON.stringify(minimal).length > maxSerializedChars) {
    return { truncated: true };
  }
  let lo = 0;
  let hi = Math.min(serialized.length, maxSerializedChars);
  let best: unknown = minimal;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = {
      truncated: true,
      totalChars: serialized.length,
      preview: `${serialized.slice(0, mid).toWellFormed()}…`,
    };
    if (JSON.stringify(candidate).length <= maxSerializedChars) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
};

const clipStepOutput = (value: unknown, step: RecipeStepSpec): unknown => {
  const maxChars = Math.min(
    MAX_STEP_MAX_CHARS,
    Math.max(100, Math.round(step.maxChars ?? DEFAULT_STEP_MAX_CHARS)),
  );
  const serialized = JSON.stringify(value) ?? "";
  if (serialized.length <= maxChars) return value;
  return fitTruncatedPreview(serialized, maxChars);
};

const validateParamValueForField = (
  name: string,
  field: RecipeParamSchemaField,
  value: unknown,
):
  | { readonly ok: true; readonly value: string | number | boolean | ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string } => {
  const maxLength = Math.min(
    MAX_PARAM_MAX_LENGTH,
    Math.max(1, Math.round(field.maxLength ?? DEFAULT_PARAM_MAX_LENGTH)),
  );
  switch (field.type) {
    case "string": {
      if (typeof value !== "string") {
        return { ok: false, reason: `Param "${name}" must be a string.` };
      }
      if (value.length > maxLength) {
        return { ok: false, reason: `Param "${name}" exceeds maxLength ${maxLength}.` };
      }
      return { ok: true, value };
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, reason: `Param "${name}" must be a finite number.` };
      }
      return { ok: true, value };
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        return { ok: false, reason: `Param "${name}" must be a boolean.` };
      }
      return { ok: true, value };
    }
    case "string_array": {
      if (!Array.isArray(value)) {
        return { ok: false, reason: `Param "${name}" must be an array of strings.` };
      }
      if (value.length > MAX_PARAM_ARRAY_ITEMS) {
        return {
          ok: false,
          reason: `Param "${name}" allows at most ${MAX_PARAM_ARRAY_ITEMS} items.`,
        };
      }
      const items: Array<string> = [];
      for (const item of value) {
        if (typeof item !== "string") {
          return { ok: false, reason: `Param "${name}" must contain only strings.` };
        }
        if (item.length > maxLength) {
          return { ok: false, reason: `Param "${name}" item exceeds maxLength ${maxLength}.` };
        }
        items.push(item);
      }
      return { ok: true, value: items };
    }
  }
};

const validateParamsSchema = (
  raw: unknown,
):
  | { readonly ok: true; readonly schema: RecipeParamsSchema }
  | { readonly ok: false; readonly reason: string } => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "`paramsSchema` must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > MAX_PARAMS) {
    return { ok: false, reason: `Recipe spec allows at most ${MAX_PARAMS} parameters.` };
  }
  const schema = Object.create(null) as Record<string, RecipeParamSchemaField>;
  for (const key of keys) {
    if (!PARAM_NAME_PATTERN.test(key) || RESERVED_OBJECT_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Invalid parameter name "${key}". Use 1-40 alphanumeric/underscore chars.`,
      };
    }
    const rawField = obj[key];
    if (rawField === null || typeof rawField !== "object" || Array.isArray(rawField)) {
      return { ok: false, reason: `Param schema "${key}" must be an object.` };
    }
    const fieldObj = rawField as Record<string, unknown>;
    const rawType = typeof fieldObj["type"] === "string" ? fieldObj["type"].trim() : "";
    if (!VALID_PARAM_TYPES.has(rawType)) {
      return {
        ok: false,
        reason: `Param "${key}" has unsupported type "${rawType}". Allowed: string, number, boolean, string_array.`,
      };
    }
    const maxLength =
      fieldObj["maxLength"] !== undefined
        ? typeof fieldObj["maxLength"] === "number" &&
          Number.isFinite(fieldObj["maxLength"]) &&
          fieldObj["maxLength"] >= 1
          ? Math.min(MAX_PARAM_MAX_LENGTH, Math.round(fieldObj["maxLength"]))
          : null
        : undefined;
    if (maxLength === null) {
      return { ok: false, reason: `Param "${key}" maxLength must be a positive number.` };
    }
    const required =
      fieldObj["required"] !== undefined
        ? typeof fieldObj["required"] === "boolean"
          ? fieldObj["required"]
          : null
        : undefined;
    if (required === null) {
      return { ok: false, reason: `Param "${key}" required must be a boolean.` };
    }
    const baseField: RecipeParamSchemaField = {
      type: rawType as RecipeParamType,
      ...(required === undefined ? {} : { required }),
      ...(maxLength === undefined ? {} : { maxLength }),
    };
    if (fieldObj["default"] !== undefined) {
      const checkedDefault = validateParamValueForField(key, baseField, fieldObj["default"]);
      if (!checkedDefault.ok) {
        return { ok: false, reason: `Invalid default for ${checkedDefault.reason}` };
      }
      schema[key] = { ...baseField, default: checkedDefault.value };
    } else {
      schema[key] = baseField;
    }
  }
  return { ok: true, schema };
};

const inspectParamTemplates = (
  value: unknown,
  paramsSchema: RecipeParamsSchema | undefined,
  depth = 0,
):
  | { readonly ok: true; readonly hasTemplates: boolean }
  | { readonly ok: false; readonly reason: string } => {
  if (depth > MAX_REDACTION_DEPTH) {
    return { ok: false, reason: "Step params exceed maximum nesting depth." };
  }
  if (typeof value === "string") {
    const exactMatch = PARAM_TEMPLATE_EXACT_PATTERN.exec(value);
    if (exactMatch !== null) {
      const paramName = exactMatch[1]!;
      if (
        paramsSchema === undefined ||
        !Object.prototype.hasOwnProperty.call(paramsSchema, paramName)
      ) {
        return {
          ok: false,
          reason: `Step references undeclared parameter "{{param.${paramName}}}".`,
        };
      }
      return { ok: true, hasTemplates: true };
    }
    PARAM_TEMPLATE_GLOBAL_PATTERN.lastIndex = 0;
    let found = false;
    let match: RegExpExecArray | null = PARAM_TEMPLATE_GLOBAL_PATTERN.exec(value);
    while (match !== null) {
      found = true;
      const paramName = match[1]!;
      const field =
        paramsSchema !== undefined && Object.prototype.hasOwnProperty.call(paramsSchema, paramName)
          ? paramsSchema[paramName]
          : undefined;
      if (field === undefined) {
        return {
          ok: false,
          reason: `Step references undeclared parameter "{{param.${paramName}}}".`,
        };
      }
      if (field.type === "string_array") {
        return {
          ok: false,
          reason: `Parameter "${paramName}" (string_array) cannot be interpolated inside a string.`,
        };
      }
      match = PARAM_TEMPLATE_GLOBAL_PATTERN.exec(value);
    }
    return { ok: true, hasTemplates: found };
  }
  if (Array.isArray(value)) {
    let hasTemplates = false;
    for (const item of value) {
      const checked = inspectParamTemplates(item, paramsSchema, depth + 1);
      if (!checked.ok) return checked;
      if (checked.hasTemplates) hasTemplates = true;
    }
    return { ok: true, hasTemplates };
  }
  if (value !== null && typeof value === "object") {
    let hasTemplates = false;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (RESERVED_OBJECT_KEYS.has(key)) {
        return { ok: false, reason: `Step params contains reserved key "${key}".` };
      }
      const checked = inspectParamTemplates(
        (value as Record<string, unknown>)[key],
        paramsSchema,
        depth + 1,
      );
      if (!checked.ok) return checked;
      if (checked.hasTemplates) hasTemplates = true;
    }
    return { ok: true, hasTemplates };
  }
  return { ok: true, hasTemplates: false };
};

const validatePreCheckPredicate = (
  raw: unknown,
  seenStepIds: ReadonlySet<string>,
  depth: number,
  counter: { count: number },
):
  | { readonly ok: true; readonly predicate: RecipePreCheckPredicate }
  | { readonly ok: false; readonly reason: string } => {
  if (depth > MAX_PREDICATE_DEPTH) {
    return {
      ok: false,
      reason: `preCheck predicate exceeds maximum nesting depth (${MAX_PREDICATE_DEPTH}).`,
    };
  }
  counter.count += 1;
  if (counter.count > MAX_PREDICATE_NODES) {
    return {
      ok: false,
      reason: `preCheck predicate exceeds maximum node count (${MAX_PREDICATE_NODES}).`,
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "preCheck predicate must be an object." };
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj["kind"] === "string" ? obj["kind"].trim() : "";

  switch (kind) {
    case "digest_unchanged": {
      if (obj["stepIds"] === undefined) {
        return { ok: true, predicate: { kind: "digest_unchanged" } };
      }
      if (!Array.isArray(obj["stepIds"]) || obj["stepIds"].length === 0) {
        return {
          ok: false,
          reason: "digest_unchanged stepIds must be a non-empty array of step IDs.",
        };
      }
      const stepIds: Array<string> = [];
      for (const rawId of obj["stepIds"]) {
        if (typeof rawId !== "string" || !seenStepIds.has(rawId)) {
          return {
            ok: false,
            reason: `digest_unchanged references unknown stepId "${String(rawId)}".`,
          };
        }
        stepIds.push(rawId);
      }
      return { ok: true, predicate: { kind: "digest_unchanged", stepIds } };
    }
    case "empty": {
      const stepId = typeof obj["stepId"] === "string" ? obj["stepId"].trim() : "";
      if (!seenStepIds.has(stepId)) {
        return { ok: false, reason: `empty predicate references unknown stepId "${stepId}".` };
      }
      let path: string | undefined;
      if (obj["path"] !== undefined) {
        if (
          typeof obj["path"] !== "string" ||
          obj["path"].trim().length === 0 ||
          parseSafeDotPath(obj["path"].trim()) === null
        ) {
          return {
            ok: false,
            reason: `empty predicate has invalid dot path "${String(obj["path"])}".`,
          };
        }
        path = obj["path"].trim();
      }
      return {
        ok: true,
        predicate: {
          kind: "empty",
          stepId,
          ...(path === undefined ? {} : { path }),
        },
      };
    }
    case "threshold": {
      const stepId = typeof obj["stepId"] === "string" ? obj["stepId"].trim() : "";
      if (!seenStepIds.has(stepId)) {
        return { ok: false, reason: `threshold predicate references unknown stepId "${stepId}".` };
      }
      let path: string | undefined;
      if (obj["path"] !== undefined) {
        if (
          typeof obj["path"] !== "string" ||
          obj["path"].trim().length === 0 ||
          parseSafeDotPath(obj["path"].trim()) === null
        ) {
          return {
            ok: false,
            reason: `threshold predicate has invalid dot path "${String(obj["path"])}".`,
          };
        }
        path = obj["path"].trim();
      }
      const op = typeof obj["op"] === "string" ? obj["op"].trim() : "";
      if (!VALID_THRESHOLD_OPS.has(op)) {
        return {
          ok: false,
          reason: `threshold predicate has unsupported op "${op}". Allowed: lt, lte, gt, gte, eq, neq.`,
        };
      }
      const value = obj["value"];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, reason: "threshold predicate requires a finite numeric `value`." };
      }
      const rawMetric = obj["metric"];
      if (rawMetric !== undefined && rawMetric !== "value" && rawMetric !== "length") {
        return { ok: false, reason: `threshold predicate metric must be "value" or "length".` };
      }
      return {
        ok: true,
        predicate: {
          kind: "threshold",
          stepId,
          ...(path === undefined ? {} : { path }),
          op: op as RecipeThresholdOp,
          value,
          ...(rawMetric === undefined ? {} : { metric: rawMetric }),
        },
      };
    }
    case "all_match":
    case "any_match": {
      const rawChildren = obj["predicates"];
      if (!Array.isArray(rawChildren) || rawChildren.length === 0) {
        return {
          ok: false,
          reason: `${kind} predicate requires a non-empty \`predicates\` array.`,
        };
      }
      const children: Array<RecipePreCheckPredicate> = [];
      for (const child of rawChildren) {
        const parsed = validatePreCheckPredicate(child, seenStepIds, depth + 1, counter);
        if (!parsed.ok) return parsed;
        children.push(parsed.predicate);
      }
      return { ok: true, predicate: { kind, predicates: children } };
    }
    default:
      return {
        ok: false,
        reason: `Unsupported preCheck predicate kind "${kind}". Allowed: digest_unchanged, empty, threshold, all_match, any_match.`,
      };
  }
};

function resolveRecipeParams(
  paramsSchema: RecipeParamsSchema | undefined,
  runtimeParams?: Readonly<Record<string, unknown>> | undefined,
):
  | {
      readonly ok: true;
      readonly resolved: Readonly<
        Record<string, string | number | boolean | ReadonlyArray<string>>
      >;
    }
  | { readonly ok: false; readonly reason: string } {
  const resolved = Object.create(null) as Record<
    string,
    string | number | boolean | ReadonlyArray<string>
  >;
  if (paramsSchema === undefined) {
    return { ok: true, resolved };
  }
  const provided =
    runtimeParams !== undefined &&
    runtimeParams !== null &&
    typeof runtimeParams === "object" &&
    !Array.isArray(runtimeParams)
      ? runtimeParams
      : {};
  for (const key of Object.keys(paramsSchema)) {
    if (RESERVED_OBJECT_KEYS.has(key)) continue;
    const field = paramsSchema[key]!;
    const hasProvided =
      Object.prototype.hasOwnProperty.call(provided, key) && provided[key] !== undefined;
    const rawVal = hasProvided ? provided[key] : field.default;
    if (rawVal === undefined) {
      if (field.required === false) continue;
      return { ok: false, reason: `Missing required recipe parameter "${key}".` };
    }
    const checked = validateParamValueForField(key, field, rawVal);
    if (!checked.ok) return checked;
    resolved[key] = checked.value;
  }
  return { ok: true, resolved };
}

const substituteParamsValue = (
  value: unknown,
  resolved: Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>>,
  depth = 0,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string } => {
  if (depth > MAX_REDACTION_DEPTH) {
    return { ok: false, reason: "Step params exceed maximum substitution depth." };
  }
  if (typeof value === "string") {
    const exactMatch = PARAM_TEMPLATE_EXACT_PATTERN.exec(value);
    if (exactMatch !== null) {
      const paramName = exactMatch[1]!;
      if (!Object.prototype.hasOwnProperty.call(resolved, paramName)) {
        return { ok: false, reason: `Missing value for parameter "${paramName}".` };
      }
      return { ok: true, value: resolved[paramName] };
    }
    PARAM_TEMPLATE_GLOBAL_PATTERN.lastIndex = 0;
    let missingParam: string | null = null;
    const replaced = value.replace(PARAM_TEMPLATE_GLOBAL_PATTERN, (_full, paramName: string) => {
      if (!Object.prototype.hasOwnProperty.call(resolved, paramName)) {
        missingParam = paramName;
        return "";
      }
      return String(resolved[paramName]);
    });
    if (missingParam !== null) {
      return { ok: false, reason: `Missing value for parameter "${missingParam}".` };
    }
    return { ok: true, value: replaced };
  }
  if (Array.isArray(value)) {
    const out: Array<unknown> = [];
    for (const item of value) {
      const substituted = substituteParamsValue(item, resolved, depth + 1);
      if (!substituted.ok) return substituted;
      out.push(substituted.value);
    }
    return { ok: true, value: out };
  }
  if (value !== null && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (RESERVED_OBJECT_KEYS.has(key)) continue;
      const substituted = substituteParamsValue(
        (value as Record<string, unknown>)[key],
        resolved,
        depth + 1,
      );
      if (!substituted.ok) return substituted;
      out[key] = substituted.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
};

const validateSafeRecipeFileReadParams = (
  stepId: string,
  params: Readonly<Record<string, unknown>> | undefined,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  const decoded = decodeFileReadParamsSync(params ?? {});
  if (decoded._tag === "None") {
    return {
      ok: false,
      reason: `Step "${stepId}" has invalid file_read params (must satisfy file-read path, integer, and byte limits).`,
    };
  }
  const paramProblem = validateFileReadParams(decoded.value, {
    allowRemotePathSyntax: decoded.value.environmentId !== undefined,
  });
  if (paramProblem !== undefined) {
    return {
      ok: false,
      reason: `Step "${stepId}" has invalid file_read params: ${paramProblem}`,
    };
  }
  const rawPath = decoded.value.path;
  if (rawPath.includes("\0")) {
    return {
      ok: false,
      reason: `Step "${stepId}" has invalid file_read path: null bytes are not allowed.`,
    };
  }
  const pathSegments = rawPath.split(/[\\/]+/u);
  if (pathSegments.includes("..")) {
    return {
      ok: false,
      reason: `Step "${stepId}" has invalid file_read path: path traversal ("..") is not allowed.`,
    };
  }
  const home = NodeOS.homedir();
  const normalizedSlashPath = rawPath.replaceAll("\\", "/");
  const expandedPath =
    normalizedSlashPath === "~"
      ? home
      : normalizedSlashPath.startsWith("~/")
        ? NodePath.join(home, normalizedSlashPath.slice(2))
        : normalizedSlashPath;
  const refused = refusedPathReason(expandedPath, home);
  if (refused !== undefined) {
    return {
      ok: false,
      reason: `Step "${stepId}" file_read path is refused because ${refused}.`,
    };
  }
  return { ok: true };
};

export function materializeRecipeSteps(
  spec: RecipeSpec,
  runtimeParams?: Readonly<Record<string, unknown>> | undefined,
):
  | { readonly ok: true; readonly steps: ReadonlyArray<RecipeStepSpec> }
  | { readonly ok: false; readonly reason: string } {
  const isV2 = spec.version === 2;
  const shouldInterpolate = isV2 && spec.paramsSchema !== undefined;
  let resolvedParams: Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>> =
    Object.create(null);
  if (shouldInterpolate) {
    const paramResult = resolveRecipeParams(spec.paramsSchema, runtimeParams);
    if (!paramResult.ok) return paramResult;
    resolvedParams = paramResult.resolved;
  }

  const materialized: Array<RecipeStepSpec> = [];
  for (const step of spec.steps) {
    let nextParams = step.params;
    if (isV2 && nextParams !== undefined) {
      if (shouldInterpolate) {
        const substituted = substituteParamsValue(nextParams, resolvedParams);
        if (!substituted.ok) return substituted;
        nextParams = substituted.value as Readonly<Record<string, unknown>>;
      } else {
        const checked = inspectParamTemplates(nextParams, undefined);
        if (!checked.ok) return { ok: false, reason: `Step "${step.id}": ${checked.reason}` };
      }
    }
    if (step.kind === "file_read") {
      const fileCheck = validateSafeRecipeFileReadParams(step.id, nextParams);
      if (!fileCheck.ok) return fileCheck;
    }
    materialized.push(
      nextParams === step.params
        ? step
        : {
            ...step,
            params: nextParams,
          },
    );
  }
  return { ok: true, steps: materialized };
}

export interface PreCheckEvaluationContext {
  readonly fullResults: Readonly<Record<string, unknown>>;
  readonly previousStepHashes: Readonly<Record<string, string>> | null;
  readonly currentStepHashes: Readonly<Record<string, string>>;
}

export type PreCheckEvaluationResult =
  | { readonly ok: true; readonly matched: boolean; readonly summary: string }
  | { readonly ok: false; readonly reason: string };

const compareThreshold = (actual: number, op: RecipeThresholdOp, target: number): boolean => {
  switch (op) {
    case "lt":
      return actual < target;
    case "lte":
      return actual <= target;
    case "gt":
      return actual > target;
    case "gte":
      return actual >= target;
    case "eq":
      return actual === target;
    case "neq":
      return actual !== target;
  }
};

const readStepTargetValue = (
  fullResults: Readonly<Record<string, unknown>>,
  stepId: string,
  path: string | undefined,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string } => {
  if (!Object.prototype.hasOwnProperty.call(fullResults, stepId)) {
    return { ok: false, reason: `Pre-check step "${stepId}" result is missing.` };
  }
  const root = fullResults[stepId];
  if (path === undefined) {
    return { ok: true, value: root };
  }
  const hit = readDotPath(root, path);
  if (hit === undefined) {
    return {
      ok: false,
      reason: `Pre-check path "${stepId}.${path}" is missing or unfamiliar.`,
    };
  }
  return { ok: true, value: hit };
};

export function evaluatePreCheckPredicate(
  predicate: RecipePreCheckPredicate,
  ctx: PreCheckEvaluationContext,
  depth = 0,
): PreCheckEvaluationResult {
  if (depth > MAX_PREDICATE_DEPTH) {
    return { ok: false, reason: "preCheck predicate exceeded maximum evaluation depth." };
  }
  switch (predicate.kind) {
    case "digest_unchanged": {
      if (ctx.previousStepHashes === null) {
        return {
          ok: true,
          matched: false,
          summary: "digest_unchanged=false (no prior baseline snapshot)",
        };
      }
      const targetIds = predicate.stepIds ?? Object.keys(ctx.currentStepHashes);
      if (targetIds.length === 0) {
        return { ok: false, reason: "digest_unchanged has no step hashes to compare." };
      }
      for (const stepId of targetIds) {
        if (!Object.prototype.hasOwnProperty.call(ctx.currentStepHashes, stepId)) {
          return { ok: false, reason: `Missing current digest for step "${stepId}".` };
        }
        if (
          !Object.prototype.hasOwnProperty.call(ctx.previousStepHashes, stepId) ||
          ctx.previousStepHashes[stepId] !== ctx.currentStepHashes[stepId]
        ) {
          return {
            ok: true,
            matched: false,
            summary: `digest_unchanged=false (step "${stepId}" digest changed)`,
          };
        }
      }
      return {
        ok: true,
        matched: true,
        summary: `digest_unchanged=true (${targetIds.length} step digest${targetIds.length === 1 ? "" : "s"} matched)`,
      };
    }
    case "empty": {
      const target = readStepTargetValue(ctx.fullResults, predicate.stepId, predicate.path);
      if (!target.ok) return target;
      const val = target.value;
      const label =
        predicate.path === undefined ? predicate.stepId : `${predicate.stepId}.${predicate.path}`;
      if (val === null || val === undefined) {
        return {
          ok: false,
          reason: `Null or undefined value for empty(${label}); fail-closed to LLM.`,
        };
      }
      if (typeof val === "string") {
        const matched = val.trim().length === 0;
        return { ok: true, matched, summary: `empty(${label})=${matched}` };
      }
      if (Array.isArray(val)) {
        const matched = val.length === 0;
        return { ok: true, matched, summary: `empty(${label})=${matched} (len=${val.length})` };
      }
      if (typeof val === "number" && Number.isFinite(val)) {
        const matched = val === 0;
        return { ok: true, matched, summary: `empty(${label})=${matched} (num=${val})` };
      }
      if (typeof val === "object") {
        const keys = Object.keys(val as Record<string, unknown>);
        const matched = keys.length === 0;
        return { ok: true, matched, summary: `empty(${label})=${matched} (keys=${keys.length})` };
      }
      return {
        ok: false,
        reason: `Unfamiliar value type "${typeof val}" for empty(${label}).`,
      };
    }
    case "threshold": {
      const target = readStepTargetValue(ctx.fullResults, predicate.stepId, predicate.path);
      if (!target.ok) return target;
      const val = target.value;
      const label =
        predicate.path === undefined ? predicate.stepId : `${predicate.stepId}.${predicate.path}`;
      const metric = predicate.metric ?? "value";
      let measured: number | null = null;
      if (metric === "length") {
        if (Array.isArray(val) || typeof val === "string") {
          measured = val.length;
        } else if (val !== null && typeof val === "object") {
          measured = Object.keys(val as Record<string, unknown>).length;
        }
      } else if (typeof val === "number" && Number.isFinite(val)) {
        measured = val;
      }
      if (measured === null || !Number.isFinite(measured)) {
        return {
          ok: false,
          reason:
            metric === "length"
              ? `Unfamiliar shape for threshold(${label}, metric="length"): expected array, string, or object.`
              : `Unfamiliar shape for threshold(${label}, metric="value"): expected finite number.`,
        };
      }
      const matched = compareThreshold(measured, predicate.op, predicate.value);
      return {
        ok: true,
        matched,
        summary: `threshold(${label} ${predicate.op} ${predicate.value})=${matched} (actual=${measured})`,
      };
    }
    case "all_match": {
      const parts: Array<string> = [];
      let allTrue = true;
      for (const child of predicate.predicates) {
        const res = evaluatePreCheckPredicate(child, ctx, depth + 1);
        if (!res.ok) return res;
        parts.push(res.summary);
        if (!res.matched) allTrue = false;
      }
      return {
        ok: true,
        matched: allTrue,
        summary: `all_match=${allTrue} [${parts.join("; ")}]`,
      };
    }
    case "any_match": {
      const parts: Array<string> = [];
      let anyTrue = false;
      for (const child of predicate.predicates) {
        const res = evaluatePreCheckPredicate(child, ctx, depth + 1);
        if (!res.ok) return res;
        parts.push(res.summary);
        if (res.matched) anyTrue = true;
      }
      return {
        ok: true,
        matched: anyTrue,
        summary: `any_match=${anyTrue} [${parts.join("; ")}]`,
      };
    }
  }
}

export function validateRecipeSpec(
  raw: unknown,
):
  | { readonly ok: true; readonly spec: RecipeSpec }
  | { readonly ok: false; readonly reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "Recipe spec must be a JSON object with a non-empty `steps` array.",
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawVersion = obj["version"];
  if (rawVersion !== undefined && rawVersion !== 1 && rawVersion !== 2) {
    return { ok: false, reason: `Unsupported recipe spec version "${String(rawVersion)}".` };
  }
  if (rawVersion === 1 && (obj["paramsSchema"] !== undefined || obj["preCheck"] !== undefined)) {
    return {
      ok: false,
      reason: "Recipe spec v1 does not support `paramsSchema` or `preCheck`; use version 2.",
    };
  }

  let paramsSchema: RecipeParamsSchema | undefined;
  if (obj["paramsSchema"] !== undefined) {
    const validatedSchema = validateParamsSchema(obj["paramsSchema"]);
    if (!validatedSchema.ok) return validatedSchema;
    paramsSchema = validatedSchema.schema;
  }

  if (!Array.isArray(obj["steps"]) || obj["steps"].length === 0) {
    return { ok: false, reason: "Recipe spec requires 1 to 8 declarative steps." };
  }
  if (obj["steps"].length > MAX_STEPS) {
    return { ok: false, reason: `Recipe spec allows at most ${MAX_STEPS} steps.` };
  }

  const seenIds = new Set<string>();
  const steps: Array<RecipeStepSpec> = [];
  for (const item of obj["steps"]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, reason: "Each recipe step must be an object." };
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
    if (!STEP_ID_PATTERN.test(id)) {
      return {
        ok: false,
        reason: `Invalid step id "${id}". Use 1-40 alphanumeric/underscore/dash chars.`,
      };
    }
    if (RESERVED_OBJECT_KEYS.has(id)) {
      return {
        ok: false,
        reason: `Step id "${id}" is reserved.`,
      };
    }
    if (seenIds.has(id)) {
      return { ok: false, reason: `Duplicate step id "${id}".` };
    }
    seenIds.add(id);

    const kind = typeof rec["kind"] === "string" ? rec["kind"].trim() : "";
    if (!VALID_STEP_KINDS.has(kind)) {
      return {
        ok: false,
        reason: `Unsupported step kind "${kind}". Allowed read-only kinds: bot_memory_read, knowledge_search, file_read, project_snapshot.`,
      };
    }

    const params =
      rec["params"] !== undefined &&
      rec["params"] !== null &&
      typeof rec["params"] === "object" &&
      !Array.isArray(rec["params"])
        ? (rec["params"] as Readonly<Record<string, unknown>>)
        : undefined;
    const isV2 = rawVersion === 2 || paramsSchema !== undefined || obj["preCheck"] !== undefined;
    let hasParamTemplates = false;
    if (isV2 && params !== undefined) {
      const checkedTemplates = inspectParamTemplates(params, paramsSchema);
      if (!checkedTemplates.ok) {
        return { ok: false, reason: `Step "${id}": ${checkedTemplates.reason}` };
      }
      hasParamTemplates = checkedTemplates.hasTemplates;
    }
    if (kind === "file_read" && !hasParamTemplates) {
      const fileCheck = validateSafeRecipeFileReadParams(id, params);
      if (!fileCheck.ok) return fileCheck;
    }
    let project: ReadonlyArray<string> | undefined;
    if (rec["project"] !== undefined) {
      if (!Array.isArray(rec["project"])) {
        return { ok: false, reason: `Step "${id}" \`project\` must be an array of dot paths.` };
      }
      if (rec["project"].length > 16) {
        return { ok: false, reason: `Step "${id}" allows at most 16 projection paths.` };
      }
      const parsedProject: Array<string> = [];
      for (const rawPath of rec["project"]) {
        if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
          return {
            ok: false,
            reason: `Step "${id}" contains an empty or non-string projection path.`,
          };
        }
        const trimmed = rawPath.trim();
        if (RESERVED_OBJECT_KEYS.has(trimmed) || parseSafeDotPath(trimmed) === null) {
          return {
            ok: false,
            reason: `Step "${id}" contains reserved or invalid projection path "${trimmed}".`,
          };
        }
        parsedProject.push(trimmed);
      }
      project = parsedProject;
    }
    const filterContains =
      typeof rec["filterContains"] === "string" && rec["filterContains"].trim().length > 0
        ? rec["filterContains"].trim().slice(0, 160)
        : undefined;
    const maxChars =
      typeof rec["maxChars"] === "number" && Number.isFinite(rec["maxChars"])
        ? Math.min(MAX_STEP_MAX_CHARS, Math.max(100, Math.round(rec["maxChars"])))
        : undefined;

    steps.push({
      id,
      kind: kind as RecipeStepKind,
      ...(params === undefined ? {} : { params }),
      ...(project === undefined || project.length === 0 ? {} : { project }),
      ...(filterContains === undefined ? {} : { filterContains }),
      ...(maxChars === undefined ? {} : { maxChars }),
    });
  }

  let expectedStepIds: ReadonlyArray<string> | undefined;
  if (obj["expectedStepIds"] !== undefined) {
    if (!Array.isArray(obj["expectedStepIds"])) {
      return { ok: false, reason: "expectedStepIds must be an array of defined step IDs." };
    }
    const parsedExpected: Array<string> = [];
    for (const rawId of obj["expectedStepIds"]) {
      if (typeof rawId !== "string" || !seenIds.has(rawId)) {
        return {
          ok: false,
          reason: `Unknown expectedStepId "${String(rawId)}" not found in recipe steps.`,
        };
      }
      parsedExpected.push(rawId);
    }
    expectedStepIds = parsedExpected;
  }

  let preCheck: RecipePreCheckSpec | undefined;
  if (obj["preCheck"] !== undefined) {
    if (
      obj["preCheck"] === null ||
      typeof obj["preCheck"] !== "object" ||
      Array.isArray(obj["preCheck"])
    ) {
      return { ok: false, reason: "`preCheck` must be an object with a `skipWhen` predicate." };
    }
    const preObj = obj["preCheck"] as Record<string, unknown>;
    const rawPredicate =
      preObj["skipWhen"] !== undefined
        ? preObj["skipWhen"]
        : preObj["kind"] !== undefined
          ? preObj
          : undefined;
    if (rawPredicate === undefined) {
      return { ok: false, reason: "`preCheck` requires a `skipWhen` predicate." };
    }
    const validatedPredicate = validatePreCheckPredicate(rawPredicate, seenIds, 0, { count: 0 });
    if (!validatedPredicate.ok) return validatedPredicate;
    const skipReason =
      typeof preObj["skipReason"] === "string" && preObj["skipReason"].trim().length > 0
        ? preObj["skipReason"].trim().slice(0, 240)
        : undefined;
    preCheck = {
      skipWhen: validatedPredicate.predicate,
      ...(skipReason === undefined ? {} : { skipReason }),
    };
  }

  const effectiveVersion: 1 | 2 | undefined =
    rawVersion === 2 || paramsSchema !== undefined || preCheck !== undefined
      ? 2
      : rawVersion === 1
        ? 1
        : undefined;

  return {
    ok: true,
    spec: {
      ...(effectiveVersion === undefined ? {} : { version: effectiveVersion }),
      ...(paramsSchema === undefined ? {} : { paramsSchema }),
      steps,
      ...(expectedStepIds === undefined || expectedStepIds.length === 0 ? {} : { expectedStepIds }),
      ...(preCheck === undefined ? {} : { preCheck }),
    },
  };
}

function extractPreviousStepHashes(
  previous: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, string>> | null {
  if (previous === null) return null;
  const nested = previous["stepHashes"];
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    const out = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(nested as Record<string, unknown>)) {
      if (RESERVED_OBJECT_KEYS.has(key)) continue;
      const val = (nested as Record<string, unknown>)[key];
      if (typeof val === "string") out[key] = val;
    }
    return out;
  }
  const legacy = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(previous)) {
    if (RESERVED_OBJECT_KEYS.has(key)) continue;
    legacy[key] = canonicalSnapshotHash(previous[key]);
  }
  return legacy;
}

const fitResultsToBudget = (
  stepIds: ReadonlyArray<string>,
  fullResults: Readonly<Record<string, unknown>>,
  stepById: ReadonlyMap<string, RecipeStepSpec>,
): { readonly results: Readonly<Record<string, unknown>>; readonly totalChars: number } => {
  const safeIds = stepIds.filter((stepId) => !RESERVED_OBJECT_KEYS.has(stepId));
  if (safeIds.length === 0) return { results: {}, totalChars: 2 };

  const entries = safeIds.map((stepId) => {
    const hasCurrent = Object.prototype.hasOwnProperty.call(fullResults, stepId);
    const step = stepById.get(stepId);
    const stepCap =
      step !== undefined
        ? Math.min(
            MAX_STEP_MAX_CHARS,
            Math.max(100, Math.round(step.maxChars ?? DEFAULT_STEP_MAX_CHARS)),
          )
        : MAX_STEP_MAX_CHARS;
    const rawValue = hasCurrent ? fullResults[stepId] : null;
    const rawSerialized = encodeRsiJson(rawValue);
    const candidate = hasCurrent
      ? step !== undefined
        ? clipStepOutput(rawValue, step)
        : rawValue
      : null;
    const serialized = encodeRsiJson(candidate);
    return { stepId, hasCurrent, stepCap, rawSerialized, candidate, serialized };
  });

  // Fast path: all clipped candidates fit within MAX_TOTAL_OUTPUT_CHARS.
  const fullMap = Object.create(null) as Record<string, unknown>;
  for (const entry of entries) fullMap[entry.stepId] = entry.candidate;
  const fullChars = encodeRsiJson(fullMap).length;
  if (fullChars <= MAX_TOTAL_OUTPUT_CHARS) {
    return { results: fullMap, totalChars: fullChars };
  }

  // Water-filling allocation: every step (up to MAX_STEPS = 8) receives a fair share so no
  // changed step is silently omitted, while smaller steps retain their full unclipped value.
  let totalOverhead = 2; // "{}"
  for (let i = 0; i < entries.length; i += 1) {
    totalOverhead += encodeRsiJson(entries[i]!.stepId).length + (i > 0 ? 2 : 1);
  }
  let remainingBudget = Math.max(0, MAX_TOTAL_OUTPUT_CHARS - totalOverhead);
  const assigned = new Map<string, unknown>();
  let unassigned = [...entries];

  let progress = true;
  while (progress && unassigned.length > 0) {
    progress = false;
    const fairShare = Math.floor(remainingBudget / unassigned.length);
    const stillOversized: typeof unassigned = [];
    for (const entry of unassigned) {
      if (entry.serialized.length <= fairShare) {
        assigned.set(entry.stepId, entry.candidate);
        remainingBudget = Math.max(0, remainingBudget - entry.serialized.length);
        progress = true;
      } else {
        stillOversized.push(entry);
      }
    }
    unassigned = stillOversized;
  }

  for (let i = 0; i < unassigned.length; i += 1) {
    const entry = unassigned[i]!;
    const remainingCount = unassigned.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    const targetBudget = Math.min(entry.stepCap, Math.max(18, share));
    // Fit the original serialized value directly so large outputs are never double-truncated.
    const fitted = entry.hasCurrent
      ? entry.rawSerialized.length <= targetBudget
        ? entry.candidate
        : fitTruncatedPreview(entry.rawSerialized, targetBudget)
      : null;
    const fittedChars = encodeRsiJson(fitted).length;
    assigned.set(entry.stepId, fitted);
    remainingBudget = Math.max(0, remainingBudget - fittedChars);
  }

  const results = Object.create(null) as Record<string, unknown>;
  for (const entry of entries) {
    results[entry.stepId] = assigned.get(entry.stepId);
  }
  return { results, totalChars: encodeRsiJson(results).length };
};

function diffRecipeSnapshots(
  previousHashes: Readonly<Record<string, string>> | null,
  currentHashes: Readonly<Record<string, string>>,
  fullResults: Readonly<Record<string, unknown>>,
  stepById: ReadonlyMap<string, RecipeStepSpec>,
): {
  readonly unchanged: boolean;
  readonly changedStepIds: ReadonlyArray<string>;
  readonly unchangedStepIds: ReadonlyArray<string>;
  readonly delta: Readonly<Record<string, unknown>>;
} {
  if (previousHashes === null) {
    const keys = Object.keys(currentHashes);
    return {
      unchanged: false,
      changedStepIds: keys,
      unchangedStepIds: [],
      delta: fitResultsToBudget(keys, fullResults, stepById).results,
    };
  }
  const changedStepIds: Array<string> = [];
  const unchangedStepIds: Array<string> = [];
  const allKeys = new Set([...Object.keys(previousHashes), ...Object.keys(currentHashes)]);
  for (const key of allKeys) {
    if (RESERVED_OBJECT_KEYS.has(key)) continue;
    const prevHash = Object.prototype.hasOwnProperty.call(previousHashes, key)
      ? previousHashes[key]
      : null;
    const currHash = Object.prototype.hasOwnProperty.call(currentHashes, key)
      ? currentHashes[key]
      : null;
    if (prevHash === currHash) {
      unchangedStepIds.push(key);
    } else {
      changedStepIds.push(key);
    }
  }
  return {
    unchanged: changedStepIds.length === 0,
    changedStepIds,
    unchangedStepIds,
    delta:
      changedStepIds.length === 0
        ? {}
        : fitResultsToBudget(changedStepIds, fullResults, stepById).results,
  };
}

const executeSteps = Effect.fn("NukoRsi.executeRecipeSteps")(function* (
  botThreadId: ThreadId,
  steps: ReadonlyArray<RecipeStepSpec>,
  executor: RecipeStepExecutor,
) {
  const fullResults = Object.create(null) as Record<string, unknown>;
  const stepHashes = Object.create(null) as Record<string, string>;
  const stepById = new Map<string, RecipeStepSpec>();
  const missingProjections: Array<string> = [];
  for (const step of steps) {
    stepById.set(step.id, step);
    const raw = yield* executor.executeStep(botThreadId, step);
    const projected = applyProjectionAndFilter(raw, step);
    fullResults[step.id] = projected.value;
    stepHashes[step.id] = canonicalSnapshotHash(projected.value);
    for (const missing of projected.missingProjections) {
      missingProjections.push(missing);
    }
  }
  const { results, totalChars } = fitResultsToBudget(
    steps.map((step) => step.id),
    fullResults,
    stepById,
  );
  const snapshotHash = canonicalSnapshotHash(stepHashes);
  return {
    results,
    fullResults,
    stepHashes,
    stepById,
    missingProjections,
    snapshotHash,
    totalChars,
  };
});

interface RecipeRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly name: string;
  readonly description: string;
  readonly status: string;
  readonly current_version: number;
  readonly spec_json: string;
  readonly last_snapshot_hash: string | null;
  readonly last_snapshot_json: string | null;
  readonly run_count: number;
  readonly unchanged_count: number;
  readonly estimated_tokens_saved: number;
  readonly last_run_at: string | null;
  readonly last_outcome: string | null;
  readonly shadow_rejected_version?: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export const isRecipeVersionShadowRejected = Effect.fn("NukoRsi.isRecipeVersionShadowRejected")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly recipeVersion: number;
      readonly lastOutcome: string | null;
      readonly shadowRejectedVersion: number | null | undefined;
    },
  ) {
    if (
      input.lastOutcome === "shadow_rejected" &&
      (input.shadowRejectedVersion === null ||
        input.shadowRejectedVersion === undefined ||
        input.shadowRejectedVersion === input.recipeVersion)
    ) {
      return true;
    }
    return yield* hasShadowRejectionForVersion(sql, {
      botThreadId: input.botThreadId,
      recipeId: input.recipeId,
      recipeVersion: input.recipeVersion,
    });
  },
);

const summaryFromRow = (row: RecipeRow): RsiRecipeSummary => {
  const parsed = parseRsiJsonObject(row.spec_json);
  const stepCount = Array.isArray(parsed?.["steps"]) ? parsed["steps"].length : 0;
  return {
    id: row.id,
    botThreadId: row.bot_thread_id as ThreadId,
    name: row.name,
    description: row.description,
    status: row.status as RsiRecipeStatus,
    version: row.current_version,
    stepCount,
    runCount: row.run_count,
    unchangedCount: row.unchanged_count,
    estimatedTokensSaved: row.estimated_tokens_saved,
    lastRunAt: row.last_run_at,
    lastOutcome: row.last_outcome,
    updatedAt: row.updated_at,
  };
};

const loadRecipeRow = Effect.fn("NukoRsi.loadRecipeRow")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  recipeId: string,
) {
  const rows = yield* sql<RecipeRow>`
    SELECT * FROM nuko_rsi_recipes
    WHERE id = ${recipeId} AND bot_thread_id = ${botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({ message: `Recipe "${recipeId}" not found for this Bot.` });
  }
  return row;
});

export const proposeRecipe = Effect.fn("NukoRsi.proposeRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId?: string | undefined;
    readonly name: string;
    readonly description: string;
    readonly spec: unknown;
    readonly reason?: string | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const validated = validateRecipeSpec(input.spec);
  if (!validated.ok) {
    return yield* new NukoRsiError({ message: validated.reason });
  }
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const specJson = encodeRsiJson(validated.spec);

  if (input.recipeId !== undefined) {
    const existing = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
    const versionId = yield* makeId("rv");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const live = yield* loadRecipeRow(sql, input.botThreadId, existing.id);
        const maxRows = yield* sql<{ readonly max_version: number | null }>`
          SELECT MAX(version) AS max_version
          FROM nuko_rsi_recipe_versions
          WHERE recipe_id = ${live.id}
        `;
        const maxStoredVersion = maxRows[0]?.max_version ?? live.current_version;
        const nextVersion = Math.max(live.current_version, maxStoredVersion) + 1;
        yield* sql`
          INSERT INTO nuko_rsi_recipe_versions (id, recipe_id, version, spec_json, reason, created_at)
          VALUES (${versionId}, ${live.id}, ${nextVersion}, ${specJson}, ${(input.reason ?? "Updated recipe spec").slice(0, 320)}, ${nowIso})
        `;
        yield* sql`
          UPDATE nuko_rsi_recipes
          SET name = ${input.name.slice(0, 160)},
              description = ${input.description.slice(0, 1_000)},
              status = 'draft',
              current_version = ${nextVersion},
              spec_json = ${specJson},
              last_snapshot_hash = NULL,
              last_snapshot_json = NULL,
              last_outcome = NULL,
              shadow_rejected_version = NULL,
              updated_at = ${nowIso}
          WHERE id = ${live.id}
        `;
      }),
    );
    const updated = yield* loadRecipeRow(sql, input.botThreadId, existing.id);
    return summaryFromRow(updated);
  }

  const id = yield* makeId("rcp");
  const versionId = yield* makeId("rv");
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO nuko_rsi_recipes (
          id, bot_thread_id, name, description, status, current_version, spec_json,
          run_count, unchanged_count, estimated_tokens_saved, created_at, updated_at
        ) VALUES (
          ${id}, ${input.botThreadId}, ${input.name.slice(0, 160)},
          ${input.description.slice(0, 1_000)}, 'draft', 1, ${specJson},
          0, 0, 0, ${nowIso}, ${nowIso}
        )
      `;
      yield* sql`
        INSERT INTO nuko_rsi_recipe_versions (id, recipe_id, version, spec_json, reason, created_at)
        VALUES (${versionId}, ${id}, 1, ${specJson}, ${(input.reason ?? "Initial recipe draft").slice(0, 320)}, ${nowIso})
      `;
    }),
  );
  const created = yield* loadRecipeRow(sql, input.botThreadId, id);
  return summaryFromRow(created);
});

export const testRecipe = Effect.fn("NukoRsi.testRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly executor: RecipeStepExecutor;
    readonly runtimeParams?: Readonly<Record<string, unknown>> | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const materialized = materializeRecipeSteps(validated.spec, input.runtimeParams);
  if (!materialized.ok) {
    return yield* new NukoRsiError({ message: materialized.reason });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const execExit = yield* Effect.exit(
    executeSteps(input.botThreadId, materialized.steps, input.executor),
  );
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  if (execExit._tag === "Failure") {
    const errMsg =
      Cause.prettyErrors(execExit.cause)[0]?.message ?? "Recipe step execution failed.";
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const runId = yield* makeId("rrun");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
        const stale =
          live.current_version !== row.current_version ||
          live.status !== row.status ||
          live.spec_json !== row.spec_json;
        yield* sql`
          INSERT INTO nuko_rsi_recipe_runs (
            id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
            diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
          ) VALUES (
            ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'test', 0,
            '', ${
              stale
                ? `Superseded test run for v${row.current_version} (current is v${live.current_version} ${live.status}).`
                : `Test execution failed: ${errMsg}`.slice(0, 320)
            },
            0, 0, ${durationMs}, ${nowIso}
          )
        `;
        if (stale) return;
        const nextStatus: RsiRecipeStatus =
          live.status === "tested" ? "draft" : (live.status as RsiRecipeStatus);
        yield* sql`
          UPDATE nuko_rsi_recipes
          SET status = ${nextStatus},
              last_outcome = 'test_failed',
              updated_at = ${nowIso}
          WHERE id = ${row.id}
            AND current_version = ${row.current_version}
            AND status = ${row.status}
        `;
      }),
    );
    return yield* Effect.failCause(execExit.cause);
  }
  const { results, fullResults, missingProjections, snapshotHash, totalChars } = execExit.value;
  const stepById = new Map(validated.spec.steps.map((step) => [step.id, step]));
  const missingSet = new Set<string>(missingProjections);
  for (const stepId of validated.spec.expectedStepIds ?? []) {
    const fullVal = fullResults[stepId];
    if (fullVal === undefined || fullVal === null) {
      missingSet.add(stepId);
      continue;
    }
    const step = stepById.get(stepId);
    if (step?.project !== undefined && step.project.length > 0) {
      if (typeof fullVal !== "object" || Array.isArray(fullVal)) {
        missingSet.add(stepId);
      } else {
        for (const path of step.project) {
          if (!Object.prototype.hasOwnProperty.call(fullVal, path)) {
            missingSet.add(`${stepId}.${path}`);
          }
        }
      }
    }
  }
  const missingExpected = [...missingSet];
  const passed = missingExpected.length === 0;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = yield* makeId("rrun");
  const testOutcome = yield* sql.withTransaction(
    Effect.gen(function* () {
      const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
      const stale =
        live.current_version !== row.current_version ||
        live.status !== row.status ||
        live.spec_json !== row.spec_json;
      const shadowRejected = yield* isRecipeVersionShadowRejected(sql, {
        botThreadId: input.botThreadId,
        recipeId: row.id,
        recipeVersion: row.current_version,
        lastOutcome: live.last_outcome,
        shadowRejectedVersion: live.shadow_rejected_version,
      });
      yield* sql`
        INSERT INTO nuko_rsi_recipe_runs (
          id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
          diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
        ) VALUES (
          ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'test', 0,
          ${snapshotHash}, ${
            stale
              ? `Superseded test run for v${row.current_version} (current is v${live.current_version} ${live.status}).`
              : shadowRejected
                ? `Shadow-rejected v${row.current_version} cannot be cleared by re-testing; propose a new version.`
                : passed
                  ? TEST_PASSED_SUMMARY
                  : `Missing expected steps: ${missingExpected.join(", ")}`
          },
          ${totalChars}, 0, ${durationMs}, ${nowIso}
        )
      `;
      if (stale) {
        return {
          superseded: true,
          shadowRejected: false,
          currentVersion: live.current_version,
          status: live.status as RsiRecipeStatus,
        };
      }
      if (shadowRejected) {
        const safeStatus: RsiRecipeStatus =
          live.status === "tested" ? "draft" : (live.status as RsiRecipeStatus);
        yield* sql`
          UPDATE nuko_rsi_recipes
          SET status = ${safeStatus},
              last_outcome = 'shadow_rejected',
              shadow_rejected_version = ${row.current_version},
              updated_at = ${nowIso}
          WHERE id = ${row.id}
            AND current_version = ${row.current_version}
            AND status = ${row.status}
        `;
        return {
          superseded: false,
          shadowRejected: true,
          currentVersion: row.current_version,
          status: safeStatus,
        };
      }
      const nextStatus: RsiRecipeStatus = passed
        ? live.status === "draft"
          ? "tested"
          : (live.status as RsiRecipeStatus)
        : live.status === "tested"
          ? "draft"
          : (live.status as RsiRecipeStatus);
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = ${nextStatus},
            last_outcome = ${passed ? "test_passed" : "test_failed"},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
          AND status = ${row.status}
      `;
      return {
        superseded: false,
        shadowRejected: false,
        currentVersion: row.current_version,
        status: nextStatus,
      };
    }),
  );

  return {
    passed: passed && !testOutcome.superseded && !testOutcome.shadowRejected,
    superseded: testOutcome.superseded,
    shadowRejected: testOutcome.shadowRejected,
    currentVersion: testOutcome.currentVersion,
    recipeId: row.id,
    version: row.current_version,
    status: testOutcome.status,
    snapshotHash,
    outputChars: totalChars,
    durationMs,
    missingExpected,
    results,
  };
});

export const adoptRecipeInTx = Effect.fn("NukoRsi.adoptRecipeInTx")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly taskId?: string | undefined;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly paramsHash?: string | undefined;
    readonly routineDefinitionHash?: string | undefined;
    readonly minConsecutiveMatches?: number | undefined;
    readonly nowIso: string;
  },
) {
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  if (row.status === "draft" || row.status === "invalidated") {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" (${row.status}) cannot be adopted until a current revision passes action="test".`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const latestTest = yield* sql<{ readonly diff_summary: string }>`
    SELECT diff_summary
    FROM nuko_rsi_recipe_runs
    WHERE recipe_id = ${row.id}
      AND bot_thread_id = ${input.botThreadId}
      AND version = ${row.current_version}
      AND mode = 'test'
      AND diff_summary NOT LIKE 'Superseded test run%'
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `;
  if (latestTest[0]?.diff_summary !== TEST_PASSED_SUMMARY) {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" v${row.current_version} requires a passing latest test run before adoption.`,
    });
  }
  if (
    yield* isRecipeVersionShadowRejected(sql, {
      botThreadId: input.botThreadId,
      recipeId: row.id,
      recipeVersion: row.current_version,
      lastOutcome: row.last_outcome,
      shadowRejectedVersion: row.shadow_rejected_version,
    })
  ) {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" v${row.current_version} was rejected during shadow verification (false suppression detected); propose a new version instead.`,
    });
  }
  if (validated.spec.preCheck !== undefined) {
    const paramsHash =
      input.paramsHash ??
      (input.params !== undefined ? computeCanonicalJsonHash(input.params) : undefined);
    const routineDefinitionHash =
      input.routineDefinitionHash ??
      (input.taskId !== undefined
        ? yield* readRoutineDefinitionHash(sql, input.taskId)
        : undefined);
    const shadowEval = yield* readShadowPromotionEvaluation(sql, {
      botThreadId: input.botThreadId,
      recipeId: row.id,
      taskId: input.taskId,
      recipeVersion: row.current_version,
      paramsHash,
      routineDefinitionHash,
      minConsecutiveMatches: input.minConsecutiveMatches,
    });
    if (!shadowEval.canPromote) {
      return yield* new NukoRsiError({
        message: `Recipe "${row.id}" v${row.current_version} with preCheck failed shadow gate: ${shadowEval.reason}`,
      });
    }
  }
  yield* sql`
    UPDATE nuko_rsi_recipes
    SET status = 'adopted',
        last_outcome = 'adopted',
        shadow_rejected_version = NULL,
        updated_at = ${input.nowIso}
    WHERE id = ${row.id}
      AND current_version = ${row.current_version}
      AND status = ${row.status}
  `;
  return {
    summary: summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id)),
    spec: validated.spec,
    version: row.current_version,
  };
});

export const adoptRecipe = Effect.fn("NukoRsi.adoptRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly taskId?: string | undefined;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly paramsHash?: string | undefined;
    readonly routineDefinitionHash?: string | undefined;
    readonly minConsecutiveMatches?: number | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const adopted = yield* sql.withTransaction(adoptRecipeInTx(sql, { ...input, nowIso }));
  return adopted.summary;
});

export const runRecipe = Effect.fn("NukoRsi.runRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly executor: RecipeStepExecutor;
    readonly forceFullOutput?: boolean | undefined;
    readonly runtimeParams?: Readonly<Record<string, unknown>> | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  if (row.status !== "adopted") {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" has status "${row.status}". Test and adopt it before running.`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const materialized = materializeRecipeSteps(validated.spec, input.runtimeParams);
  if (!materialized.ok) {
    return yield* new NukoRsiError({ message: materialized.reason });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const { results, fullResults, stepHashes, stepById, snapshotHash, totalChars } =
    yield* executeSteps(input.botThreadId, materialized.steps, input.executor);
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  const previousStepHashes = extractPreviousStepHashes(
    parseRsiJsonObject(row.last_snapshot_json ?? ""),
  );
  const allStepIds = Object.keys(stepHashes);
  const diff =
    input.forceFullOutput === true || row.last_snapshot_hash === null
      ? {
          unchanged: false,
          changedStepIds: allStepIds,
          unchangedStepIds: [] as ReadonlyArray<string>,
          delta: results,
        }
      : row.last_snapshot_hash === snapshotHash
        ? {
            unchanged: true,
            changedStepIds: [] as ReadonlyArray<string>,
            unchangedStepIds: allStepIds,
            delta: {} as Readonly<Record<string, unknown>>,
          }
        : diffRecipeSnapshots(previousStepHashes, stepHashes, fullResults, stepById);

  const outputPayload = diff.unchanged ? {} : diff.delta;
  const returnedChars = encodeRsiJson(outputPayload).length;
  // Character-heuristic token estimate (~4 chars/token) for omitted recipe payload.
  const estimatedTokensSaved = Math.max(0, Math.round((totalChars - returnedChars) / 4));
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = yield* makeId("rrun");
  const diffSummary = diff.unchanged
    ? `Unchanged (${validated.spec.steps.length} steps matched prior hash).`
    : `Changed steps: ${diff.changedStepIds.join(", ") || "none"} (unchanged: ${diff.unchangedStepIds.length}).`;
  const storedSnapshotJson = encodeRsiJson({ version: 2, stepHashes });

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
      if (
        live.current_version !== row.current_version ||
        live.status !== "adopted" ||
        live.spec_json !== row.spec_json ||
        live.last_snapshot_hash !== row.last_snapshot_hash ||
        live.last_run_at !== row.last_run_at ||
        live.run_count !== row.run_count
      ) {
        return yield* new NukoRsiError({
          message: `Recipe "${row.id}" changed concurrently while running (now v${live.current_version} ${live.status}, runs=${live.run_count}); discarded stale snapshot.`,
        });
      }
      yield* sql`
        INSERT INTO nuko_rsi_recipe_runs (
          id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
          diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
        ) VALUES (
          ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'run',
          ${diff.unchanged ? 1 : 0}, ${snapshotHash}, ${diffSummary.slice(0, 320)},
          ${returnedChars}, ${estimatedTokensSaved}, ${durationMs}, ${nowIso}
        )
      `;
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET last_snapshot_hash = ${snapshotHash},
            last_snapshot_json = ${storedSnapshotJson},
            run_count = run_count + 1,
            unchanged_count = unchanged_count + ${diff.unchanged ? 1 : 0},
            estimated_tokens_saved = estimated_tokens_saved + ${estimatedTokensSaved},
            last_run_at = ${nowIso},
            last_outcome = ${diff.unchanged ? "unchanged" : "changed"},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
          AND status = 'adopted'
          AND run_count = ${row.run_count}
      `;
      if (diff.unchanged && estimatedTokensSaved > 0) {
        const awId = yield* makeId("aw");
        yield* recordAvoidedWorkRow(sql, {
          id: awId,
          botThreadId: input.botThreadId,
          kind: "recipe_unchanged",
          measuredTokensSaved: 0,
          estimatedTokensSaved,
          estimatedUsdSaved: 0,
          detail: `Recipe "${row.name}" (${row.id}) unchanged across ${validated.spec.steps.length} steps`,
          createdAt: nowIso,
        });
      }
    }),
  );

  return {
    recipeId: row.id,
    name: row.name,
    version: row.current_version,
    unchanged: diff.unchanged,
    snapshotHash,
    changedStepIds: diff.changedStepIds,
    unchangedStepIds: diff.unchangedStepIds,
    estimatedTokensSaved,
    durationMs,
    summary: diffSummary,
    ...(diff.unchanged ? {} : { delta: diff.delta }),
  };
});

export const rollbackRecipe = Effect.fn("NukoRsi.rollbackRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly targetVersion?: number | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
      const desiredVersion = input.targetVersion ?? Math.max(1, row.current_version - 1);
      const versions = yield* sql<{ readonly version: number; readonly spec_json: string }>`
        SELECT version, spec_json
        FROM nuko_rsi_recipe_versions
        WHERE recipe_id = ${row.id} AND version = ${desiredVersion}
        LIMIT 1
      `;
      const target = versions[0];
      if (target === undefined) {
        return yield* new NukoRsiError({
          message: `Recipe "${row.id}" version v${desiredVersion} not found.`,
        });
      }
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = 'rolled_back',
            current_version = ${target.version},
            spec_json = ${target.spec_json},
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            last_outcome = ${`rolled_back_to_v${target.version}`},
            shadow_rejected_version = NULL,
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
      `;
      yield* disablePreCheckBindingsForRecipe(sql, {
        botThreadId: input.botThreadId,
        recipeId: row.id,
        nowIso,
      });
      return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id));
    }),
  );
});

export const invalidateRecipe = Effect.fn("NukoRsi.invalidateRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly reason?: string | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = 'invalidated',
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            last_outcome = ${(input.reason ?? "invalidated").slice(0, 120)},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
      `;
      yield* disablePreCheckBindingsForRecipe(sql, {
        botThreadId: input.botThreadId,
        recipeId: row.id,
        nowIso,
      });
    }),
  );
  return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id));
});

export const runAdHocRecipeBatch = Effect.fn("NukoRsi.runAdHocRecipeBatch")(function* (input: {
  readonly botThreadId: ThreadId;
  readonly steps: unknown;
  readonly executor: RecipeStepExecutor;
}) {
  const validated = validateRecipeSpec({ steps: input.steps });
  if (!validated.ok) {
    return yield* new NukoRsiError({ message: validated.reason });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const { results, totalChars } = yield* executeSteps(
    input.botThreadId,
    validated.spec.steps,
    input.executor,
  );
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  return {
    stepCount: validated.spec.steps.length,
    outputChars: totalChars,
    durationMs,
    results,
  };
});

export interface RoutinePreCheckInput {
  readonly botThreadId: ThreadId;
  readonly taskId: string;
  readonly recipeId: string;
  readonly occurrenceId?: string | undefined;
  readonly executor: RecipeStepExecutor;
  readonly runtimeParams?: Readonly<Record<string, unknown>> | undefined;
  readonly launchDefinition?: LaunchRoutineDefinitionPayload | undefined;
  readonly timeoutMs?: number | undefined;
  readonly persistSnapshot?: boolean | undefined;
  readonly recordAvoidedWork?: boolean | undefined;
  /**
   * Optional transactional callback invoked inside the skip transaction after re-checking recipe
   * and binding eligibility (e.g. re-checking routine failure state and inserting the skipped
   * occurrence atomically alongside avoided-work). Returning `false` rolls back and falls back.
   */
  readonly verifyAndCommitSkip?: (
    txSql: SqlClient.SqlClient,
    skipReason: string,
  ) => Effect.Effect<boolean, SqlError.SqlError | NukoRsiError>;
}

export type RoutinePreCheckEvaluation =
  | {
      readonly decision: "skip";
      readonly recipeId: string;
      readonly recipeVersion: number;
      readonly skipReason: string;
      readonly snapshotHash: string;
      readonly predicateSummary: string;
      readonly measurementMode: AvoidedWorkMeasurementMode;
      readonly measuredTokensSaved: number;
      readonly estimatedTokensSaved: number;
      readonly estimatedUsdSaved: number;
      readonly durationMs: number;
    }
  | {
      readonly decision: "run_llm";
      readonly recipeId: string;
      readonly recipeVersion: number;
      readonly reason: string;
      readonly snapshotHash: string;
      readonly predicateSummary: string;
      readonly changedStepIds: ReadonlyArray<string>;
      readonly unchangedStepIds: ReadonlyArray<string>;
      readonly delta: Readonly<Record<string, unknown>>;
      readonly durationMs: number;
    }
  | {
      readonly decision: "fallback_llm";
      readonly recipeId: string;
      readonly recipeVersion: number | null;
      readonly reason: string;
      readonly durationMs: number;
    };

const PRECHECK_FALLBACK_ESTIMATED_TOKENS = 15_000;
const PRECHECK_FALLBACK_ESTIMATED_USD = 0.03;

/**
 * Pure symbolic evaluation of a RecipeSpec against an executor and optional prior step hashes.
 * Used both by the pre-launch routine gate and by shadow verification without mutating state.
 */
export const evaluateRecipePreCheckSnapshot = Effect.fn("NukoRsi.evaluateRecipePreCheckSnapshot")(
  function* (input: {
    readonly botThreadId: ThreadId;
    readonly spec: RecipeSpec;
    readonly executor: RecipeStepExecutor;
    readonly runtimeParams?: Readonly<Record<string, unknown>> | undefined;
    readonly previousStepHashes: Readonly<Record<string, string>> | null;
    readonly timeoutMs?: number | undefined;
  }) {
    const startedMs = yield* Clock.currentTimeMillis;
    const elapsed = () =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, now - startedMs)));

    const materialized = materializeRecipeSteps(input.spec, input.runtimeParams);
    if (!materialized.ok) {
      return {
        decision: "fallback_llm" as const,
        reason: materialized.reason,
        durationMs: yield* elapsed(),
      };
    }

    const timeoutMs = Math.max(50, Math.round(input.timeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS));
    const execExit = yield* executeSteps(
      input.botThreadId,
      materialized.steps,
      input.executor,
    ).pipe(Effect.timeoutOption(timeoutMs), Effect.exit);

    const durationMs = yield* elapsed();
    if (execExit._tag === "Failure") {
      const errMsg =
        Cause.prettyErrors(execExit.cause)[0]?.message ?? "Pre-check recipe step failed.";
      return {
        decision: "fallback_llm" as const,
        reason: `Pre-check step error: ${errMsg}`,
        durationMs,
      };
    }
    if (Option.isNone(execExit.value)) {
      return {
        decision: "fallback_llm" as const,
        reason: `Pre-check recipe timed out after ${timeoutMs}ms.`,
        durationMs,
      };
    }

    const {
      results,
      fullResults,
      stepHashes,
      stepById,
      missingProjections,
      snapshotHash,
      totalChars,
    } = execExit.value.value;

    if (missingProjections.length > 0) {
      return {
        decision: "fallback_llm" as const,
        reason: `Pre-check missing projected fields: ${missingProjections.join(", ")}`,
        durationMs,
      };
    }

    for (const expectedId of input.spec.expectedStepIds ?? []) {
      const val = fullResults[expectedId];
      if (val === undefined || val === null) {
        return {
          decision: "fallback_llm" as const,
          reason: `Pre-check expected step "${expectedId}" returned empty/null.`,
          durationMs,
        };
      }
    }

    const predicate: RecipePreCheckPredicate = input.spec.preCheck?.skipWhen ?? {
      kind: "digest_unchanged",
    };
    const evaluated = evaluatePreCheckPredicate(predicate, {
      fullResults,
      previousStepHashes: input.previousStepHashes,
      currentStepHashes: stepHashes,
    });
    if (!evaluated.ok) {
      return {
        decision: "fallback_llm" as const,
        reason: `Pre-check predicate fallback: ${evaluated.reason}`,
        durationMs,
      };
    }

    const allStepIds = Object.keys(stepHashes);
    const diff =
      input.previousStepHashes === null
        ? {
            unchanged: false,
            changedStepIds: allStepIds,
            unchangedStepIds: [] as ReadonlyArray<string>,
            delta: results,
          }
        : diffRecipeSnapshots(input.previousStepHashes, stepHashes, fullResults, stepById);

    if (evaluated.matched) {
      return {
        decision: "skip" as const,
        skipReason:
          input.spec.preCheck?.skipReason ??
          `Pre-check recipe proved nothing to report (${evaluated.summary}).`,
        snapshotHash,
        stepHashes,
        predicateSummary: evaluated.summary,
        totalChars,
        durationMs,
      };
    }

    return {
      decision: "run_llm" as const,
      reason: `Pre-check requires LLM turn (${evaluated.summary}).`,
      snapshotHash,
      stepHashes,
      predicateSummary: evaluated.summary,
      changedStepIds: diff.changedStepIds,
      unchangedStepIds: diff.unchangedStepIds,
      delta: diff.delta,
      totalChars,
      durationMs,
    };
  },
);

/**
 * Deterministic pre-launch routine gate backed by an adopted RecipeSpec v2.
 * Fail-closed: on any error, timeout, missing param, unfamiliar shape, or concurrency conflict,
 * returns `fallback_llm` so the caller launches the unmodified full LLM routine.
 */
export const evaluateRoutinePreCheckRecipe = Effect.fn("NukoRsi.evaluateRoutinePreCheckRecipe")(
  function* (
    sql: SqlClient.SqlClient,
    input: RoutinePreCheckInput,
  ): Effect.fn.Return<RoutinePreCheckEvaluation> {
    const startedMs = yield* Clock.currentTimeMillis;
    const elapsed = () =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, now - startedMs)));

    const run = Effect.gen(function* () {
      yield* ensureRsiTables(sql);
      const rowExit = yield* Effect.exit(loadRecipeRow(sql, input.botThreadId, input.recipeId));
      if (rowExit._tag === "Failure") {
        return {
          decision: "fallback_llm" as const,
          recipeId: input.recipeId,
          recipeVersion: null,
          reason: `Pre-check recipe "${input.recipeId}" could not be loaded.`,
          durationMs: yield* elapsed(),
        };
      }
      const row = rowExit.value;
      if (row.status !== "adopted") {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Pre-check recipe "${row.id}" is "${row.status}" (requires "adopted").`,
          durationMs: yield* elapsed(),
        };
      }
      const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
      if (!validated.ok) {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Stored pre-check recipe spec is invalid: ${validated.reason}`,
          durationMs: yield* elapsed(),
        };
      }

      const paramsHash = computeCanonicalJsonHash(input.runtimeParams ?? {});
      const resolvedLaunchDef =
        input.launchDefinition !== undefined
          ? yield* resolveLaunchRoutineDefinitionHash(sql, input.taskId, input.launchDefinition)
          : null;
      if (resolvedLaunchDef !== null && !resolvedLaunchDef.matchesCurrentDb) {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Routine "${input.taskId}" launch payload does not match current DB definition; falling back to LLM.`,
          durationMs: yield* elapsed(),
        };
      }
      const currentRoutineDefinitionHash =
        resolvedLaunchDef !== null
          ? resolvedLaunchDef.launchDefinitionHash
          : yield* readRoutineDefinitionHash(sql, input.taskId);

      const shadowEval = yield* readShadowPromotionEvaluation(sql, {
        botThreadId: input.botThreadId,
        recipeId: row.id,
        taskId: input.taskId,
        recipeVersion: row.current_version,
        paramsHash,
        routineDefinitionHash: currentRoutineDefinitionHash,
      });
      if (!shadowEval.canPromote) {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Pre-check recipe "${row.id}" v${row.current_version} is not shadow-verified for task "${input.taskId}": ${shadowEval.reason}`,
          durationMs: yield* elapsed(),
        };
      }

      // Reconcile any previously settled/abandoned pending snapshots before reading the baseline.
      yield* reconcilePendingRoutinePreCheckSnapshots(sql, input.taskId);

      const bindingRows = yield* sql<{
        readonly task_id: string;
        readonly bot_thread_id: string;
        readonly pre_check_recipe_id: string;
        readonly params_hash: string;
        readonly routine_definition_hash?: string | null;
        readonly enabled: number;
        readonly baseline_recipe_version: number | null;
        readonly baseline_params_hash: string | null;
        readonly last_snapshot_hash: string | null;
        readonly last_snapshot_json: string | null;
      }>`
        SELECT task_id, bot_thread_id, pre_check_recipe_id, params_hash, routine_definition_hash,
               enabled, baseline_recipe_version, baseline_params_hash, last_snapshot_hash, last_snapshot_json
        FROM nuko_rsi_routine_precheck_bindings
        WHERE task_id = ${input.taskId}
          AND bot_thread_id = ${input.botThreadId}
          AND pre_check_recipe_id = ${row.id}
        LIMIT 1
      `;
      const binding = bindingRows[0];
      if (binding === undefined || binding.enabled !== 1) {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Routine "${input.taskId}" has no enabled pre-check binding for recipe "${row.id}".`,
          durationMs: yield* elapsed(),
        };
      }
      if (binding.params_hash !== "" && binding.params_hash !== paramsHash) {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Pre-check runtime parameters do not match active binding for routine "${input.taskId}".`,
          durationMs: yield* elapsed(),
        };
      }
      if (
        binding.routine_definition_hash == null ||
        binding.routine_definition_hash === "" ||
        binding.routine_definition_hash !== currentRoutineDefinitionHash
      ) {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: `Routine "${input.taskId}" definition changed since pre-check binding was approved; falling back to LLM.`,
          durationMs: yield* elapsed(),
        };
      }

      // Read digest baseline strictly scoped to (task_id, recipe_version, params_hash) on the
      // binding row; NEVER share nuko_rsi_recipes.last_snapshot_hash across routines or ad-hoc runs.
      const baselineMatches =
        binding.baseline_recipe_version === row.current_version &&
        binding.baseline_params_hash === paramsHash &&
        binding.last_snapshot_hash !== null;
      const expectedBaselineSnapshotHash = baselineMatches ? binding.last_snapshot_hash : null;
      const observedBindingSnapshotHash = binding.last_snapshot_hash;
      const previousStepHashes = baselineMatches
        ? extractPreviousStepHashes(parseRsiJsonObject(binding.last_snapshot_json ?? ""))
        : null;

      const evalResult = yield* evaluateRecipePreCheckSnapshot({
        botThreadId: input.botThreadId,
        spec: validated.spec,
        executor: input.executor,
        runtimeParams: input.runtimeParams,
        previousStepHashes,
        timeoutMs: input.timeoutMs,
      });

      if (evalResult.decision === "fallback_llm") {
        return {
          decision: "fallback_llm" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          reason: evalResult.reason,
          durationMs: evalResult.durationMs,
        };
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const shouldPersist = input.persistSnapshot !== false;
      const shouldRecordAvoided = input.recordAvoidedWork !== false;

      if (evalResult.decision === "skip") {
        const trailing = yield* readRoutineTrailingAverageCost(sql, {
          botThreadId: input.botThreadId,
          taskId: input.taskId,
        }).pipe(Effect.orElseSucceed(() => ({ sampleCount: 0, avgTokens: 0, avgUsdCost: 0 })));
        const hasMeasured = trailing.sampleCount > 0 && trailing.avgTokens > 0;
        const measurementMode: AvoidedWorkMeasurementMode = hasMeasured ? "measured" : "estimated";
        const measuredTokensSaved = hasMeasured ? trailing.avgTokens : 0;
        const estimatedTokensSaved = hasMeasured ? 0 : PRECHECK_FALLBACK_ESTIMATED_TOKENS;
        const estimatedUsdSaved = hasMeasured
          ? trailing.avgUsdCost
          : PRECHECK_FALLBACK_ESTIMATED_USD;

        if (shouldPersist) {
          const runId = yield* makeId("rrun");
          const persistExit = yield* Effect.exit(
            sql.withTransaction(
              Effect.gen(function* () {
                const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
                if (
                  live.current_version !== row.current_version ||
                  live.status !== "adopted" ||
                  live.spec_json !== row.spec_json
                ) {
                  return yield* new NukoRsiError({
                    message: "Pre-check recipe changed concurrently; falling back to LLM.",
                  });
                }
                if (
                  yield* isRecipeVersionShadowRejected(sql, {
                    botThreadId: input.botThreadId,
                    recipeId: row.id,
                    recipeVersion: row.current_version,
                    lastOutcome: live.last_outcome,
                    shadowRejectedVersion: live.shadow_rejected_version,
                  })
                ) {
                  return yield* new NukoRsiError({
                    message: "Pre-check recipe was shadow-rejected; falling back to LLM.",
                  });
                }
                const liveLaunchDef =
                  input.launchDefinition !== undefined
                    ? yield* resolveLaunchRoutineDefinitionHash(
                        sql,
                        input.taskId,
                        input.launchDefinition,
                      )
                    : null;
                if (liveLaunchDef !== null && !liveLaunchDef.matchesCurrentDb) {
                  return yield* new NukoRsiError({
                    message:
                      "Routine launch payload no longer matches live DB definition; falling back to LLM.",
                  });
                }
                const liveRoutineDefinitionHash =
                  liveLaunchDef !== null
                    ? liveLaunchDef.launchDefinitionHash
                    : yield* readRoutineDefinitionHash(sql, input.taskId);
                const liveBindings = yield* sql<{
                  readonly enabled: number;
                  readonly pre_check_recipe_id: string;
                  readonly params_hash: string;
                  readonly routine_definition_hash?: string | null;
                  readonly baseline_recipe_version: number | null;
                  readonly baseline_params_hash: string | null;
                  readonly last_snapshot_hash: string | null;
                }>`
                  SELECT enabled, pre_check_recipe_id, params_hash, routine_definition_hash,
                         baseline_recipe_version, baseline_params_hash, last_snapshot_hash
                  FROM nuko_rsi_routine_precheck_bindings
                  WHERE task_id = ${input.taskId}
                    AND bot_thread_id = ${input.botThreadId}
                  LIMIT 1
                `;
                const liveBinding = liveBindings[0];
                if (
                  liveBinding === undefined ||
                  liveBinding.enabled !== 1 ||
                  liveBinding.pre_check_recipe_id !== row.id ||
                  (liveBinding.params_hash !== "" && liveBinding.params_hash !== paramsHash) ||
                  liveBinding.routine_definition_hash !== currentRoutineDefinitionHash ||
                  liveRoutineDefinitionHash !== currentRoutineDefinitionHash ||
                  liveBinding.last_snapshot_hash !== observedBindingSnapshotHash ||
                  (baselineMatches &&
                    (liveBinding.baseline_recipe_version !== row.current_version ||
                      liveBinding.baseline_params_hash !== paramsHash ||
                      liveBinding.last_snapshot_hash !== expectedBaselineSnapshotHash))
                ) {
                  return yield* new NukoRsiError({
                    message:
                      "Pre-check binding, routine definition, or baseline digest changed concurrently; falling back to LLM.",
                  });
                }
                if (input.verifyAndCommitSkip !== undefined) {
                  const committed = yield* input.verifyAndCommitSkip(sql, evalResult.skipReason);
                  if (!committed) {
                    return yield* new NukoRsiError({
                      message: "Routine skip precondition no longer held; falling back to LLM.",
                    });
                  }
                }
                yield* sql`
                  INSERT INTO nuko_rsi_recipe_runs (
                    id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
                    diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
                  ) VALUES (
                    ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'precheck_skip',
                    1, ${evalResult.snapshotHash}, ${evalResult.predicateSummary.slice(0, 320)},
                    0, ${hasMeasured ? measuredTokensSaved : estimatedTokensSaved},
                    ${evalResult.durationMs}, ${nowIso}
                  )
                `;
                yield* sql`
                  UPDATE nuko_rsi_recipes
                  SET run_count = run_count + 1,
                      unchanged_count = unchanged_count + 1,
                      estimated_tokens_saved = estimated_tokens_saved + ${hasMeasured ? measuredTokensSaved : estimatedTokensSaved},
                      last_run_at = ${nowIso},
                      last_outcome = 'precheck_skip',
                      updated_at = ${nowIso}
                  WHERE id = ${row.id}
                    AND current_version = ${row.current_version}
                    AND status = 'adopted'
                `;
                if (shouldRecordAvoided) {
                  const awId =
                    input.occurrenceId !== undefined
                      ? `aw-precheck:${input.occurrenceId}`
                      : yield* makeId("aw-precheck");
                  yield* recordAvoidedWorkRow(sql, {
                    id: awId,
                    botThreadId: input.botThreadId,
                    kind: "recipe_unchanged",
                    measurementMode,
                    measuredTokensSaved,
                    estimatedTokensSaved,
                    estimatedUsdSaved,
                    detail: `Pre-check recipe "${row.name}" (${row.id}) skipped routine ${input.taskId}: ${evalResult.predicateSummary}`,
                    createdAt: nowIso,
                  });
                }
              }),
            ),
          );
          if (persistExit._tag === "Failure") {
            return {
              decision: "fallback_llm" as const,
              recipeId: row.id,
              recipeVersion: row.current_version,
              reason: "Failed to persist pre-check skip transaction; falling back to LLM.",
              durationMs: yield* elapsed(),
            };
          }
        }

        return {
          decision: "skip" as const,
          recipeId: row.id,
          recipeVersion: row.current_version,
          skipReason: evalResult.skipReason,
          snapshotHash: evalResult.snapshotHash,
          predicateSummary: evalResult.predicateSummary,
          measurementMode,
          measuredTokensSaved,
          estimatedTokensSaved,
          estimatedUsdSaved,
          durationMs: evalResult.durationMs,
        };
      }

      // Decision is run_llm: NEVER advance the binding's baseline before the routine settles!
      // Instead persist a pending snapshot keyed by occurrence_id so settlement promotes it
      // only when the routine completes without failure (matching heartbeat's contract).
      if (shouldPersist) {
        const storedSnapshotJson = encodeRsiJson({
          version: 2,
          stepHashes: evalResult.stepHashes,
        });
        const runId = yield* makeId("rrun");
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
              if (
                live.current_version !== row.current_version ||
                live.status !== "adopted" ||
                live.spec_json !== row.spec_json
              ) {
                return;
              }
              yield* sql`
                INSERT INTO nuko_rsi_recipe_runs (
                  id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
                  diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
                ) VALUES (
                  ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'precheck_run',
                  0, ${evalResult.snapshotHash}, ${evalResult.predicateSummary.slice(0, 320)},
                  ${encodeRsiJson(evalResult.delta).length}, 0, ${evalResult.durationMs}, ${nowIso}
                )
              `;
              yield* sql`
                UPDATE nuko_rsi_recipes
                SET run_count = run_count + 1,
                    last_run_at = ${nowIso},
                    last_outcome = 'precheck_run_llm',
                    updated_at = ${nowIso}
                WHERE id = ${row.id}
                  AND current_version = ${row.current_version}
                  AND status = 'adopted'
              `;
              if (input.occurrenceId !== undefined) {
                yield* recordPendingRoutinePreCheckSnapshot(sql, {
                  occurrenceId: input.occurrenceId,
                  taskId: input.taskId,
                  botThreadId: input.botThreadId,
                  recipeId: row.id,
                  recipeVersion: row.current_version,
                  paramsHash,
                  routineDefinitionHash: currentRoutineDefinitionHash,
                  snapshotHash: evalResult.snapshotHash,
                  snapshotJson: storedSnapshotJson,
                  createdAt: nowIso,
                });
              }
            }),
          )
          .pipe(Effect.ignore);
      }

      return {
        decision: "run_llm" as const,
        recipeId: row.id,
        recipeVersion: row.current_version,
        reason: evalResult.reason,
        snapshotHash: evalResult.snapshotHash,
        predicateSummary: evalResult.predicateSummary,
        changedStepIds: evalResult.changedStepIds,
        unchangedStepIds: evalResult.unchangedStepIds,
        delta: evalResult.delta,
        durationMs: evalResult.durationMs,
      };
    });

    return yield* run.pipe(
      Effect.catchCause((cause) =>
        elapsed().pipe(
          Effect.map((durationMs) => ({
            decision: "fallback_llm" as const,
            recipeId: input.recipeId,
            recipeVersion: null,
            reason: `Pre-check unexpected error: ${Cause.prettyErrors(cause)[0]?.message ?? "unknown error"}`,
            durationMs,
          })),
        ),
      ),
    );
  },
);

/**
 * Server-owned shadow prediction capture invoked at scheduled routine launch time.
 * Evaluates every enabled shadow watch registered for `(taskId, botThreadId)` against its
 * server-owned prior snapshot and persists the prediction in `nuko_rsi_routine_precheck_shadow_pending`
 * so `settleOccurrence` can compare prediction vs. authoritative settlement outcome.
 */
export const captureRoutineShadowPredictionsAtLaunch = Effect.fn(
  "NukoRsi.captureRoutineShadowPredictionsAtLaunch",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly taskId: string;
    readonly occurrenceId: string;
    readonly executor: RecipeStepExecutor;
    readonly startedAt: string;
    readonly launchDefinition?: LaunchRoutineDefinitionPayload | undefined;
    readonly timeoutMs?: number | undefined;
  },
) {
  const watches = yield* listEnabledRoutinePreCheckShadowWatches(
    sql,
    input.taskId,
    input.botThreadId,
  );
  if (watches.length === 0) return 0;

  const resolvedLaunchDef =
    input.launchDefinition !== undefined
      ? yield* resolveLaunchRoutineDefinitionHash(sql, input.taskId, input.launchDefinition)
      : null;
  if (resolvedLaunchDef !== null && !resolvedLaunchDef.matchesCurrentDb) {
    return 0;
  }
  const currentRoutineDefinitionHash =
    resolvedLaunchDef !== null
      ? resolvedLaunchDef.launchDefinitionHash
      : yield* readRoutineDefinitionHash(sql, input.taskId);
  let captured = 0;

  for (const watch of watches) {
    if (watch.routineDefinitionHash !== currentRoutineDefinitionHash) continue;

    const rowExit = yield* Effect.exit(loadRecipeRow(sql, input.botThreadId, watch.recipeId));
    if (rowExit._tag === "Failure") continue;
    const row = rowExit.value;
    if (
      row.current_version !== watch.recipeVersion ||
      row.status === "invalidated" ||
      row.status === "rolled_back"
    ) {
      continue;
    }
    if (
      yield* isRecipeVersionShadowRejected(sql, {
        botThreadId: input.botThreadId,
        recipeId: row.id,
        recipeVersion: row.current_version,
        lastOutcome: row.last_outcome,
        shadowRejectedVersion: row.shadow_rejected_version,
      })
    ) {
      continue;
    }
    const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
    if (!validated.ok) continue;

    const previousStepHashes =
      watch.lastSnapshotJson !== null
        ? extractPreviousStepHashes(parseRsiJsonObject(watch.lastSnapshotJson))
        : null;

    const evalResult = yield* evaluateRecipePreCheckSnapshot({
      botThreadId: input.botThreadId,
      spec: validated.spec,
      executor: input.executor,
      runtimeParams: watch.params,
      previousStepHashes,
      timeoutMs: input.timeoutMs,
    });

    const detail =
      evalResult.decision === "fallback_llm" ? evalResult.reason : evalResult.predicateSummary;
    const snapshotHash = evalResult.decision === "fallback_llm" ? null : evalResult.snapshotHash;
    const snapshotJson =
      evalResult.decision === "fallback_llm"
        ? null
        : encodeRsiJson({ version: 2, stepHashes: evalResult.stepHashes });

    const committed = yield* sql.withTransaction(
      Effect.gen(function* () {
        // Revalidate launch definition and shadow watch atomically in the insert transaction
        // so an edit while async recipe steps ran can never persist a stale prediction.
        const liveDefinitionHash =
          input.launchDefinition !== undefined
            ? yield* resolveLaunchRoutineDefinitionHash(sql, input.taskId, input.launchDefinition)
            : null;
        if (
          liveDefinitionHash !== null &&
          (!liveDefinitionHash.matchesCurrentDb ||
            liveDefinitionHash.launchDefinitionHash !== currentRoutineDefinitionHash)
        ) {
          return false;
        }
        if (
          liveDefinitionHash === null &&
          (yield* readRoutineDefinitionHash(sql, input.taskId)) !== currentRoutineDefinitionHash
        ) {
          return false;
        }
        const liveWatches = yield* listEnabledRoutinePreCheckShadowWatches(
          sql,
          input.taskId,
          input.botThreadId,
        );
        const stillWatched = liveWatches.some(
          (w) =>
            w.recipeId === row.id &&
            w.recipeVersion === row.current_version &&
            w.paramsHash === watch.paramsHash &&
            w.routineDefinitionHash === currentRoutineDefinitionHash,
        );
        if (!stillWatched) {
          return false;
        }
        yield* recordPendingRoutineShadowPrediction(sql, {
          occurrenceId: input.occurrenceId,
          taskId: input.taskId,
          botThreadId: input.botThreadId,
          recipeId: row.id,
          recipeVersion: row.current_version,
          paramsHash: watch.paramsHash,
          routineDefinitionHash: currentRoutineDefinitionHash,
          predictedDecision: evalResult.decision,
          snapshotHash,
          snapshotJson,
          detail,
          createdAt: input.startedAt,
        });
        return true;
      }),
    );
    if (committed) {
      captured += 1;
    }
  }

  return captured;
});
