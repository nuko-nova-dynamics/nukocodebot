import * as Predicate from "effect/Predicate";
import type * as McpSchema from "effect/ai/McpSchema";

type Json = unknown;
type JsonObject = { [key: string]: Json };

// Non-structural annotations and value-range constraints on output schemas add token overhead
// without helping clients call tools or validate runtime structuredContent shapes.
const STRIPPED_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  "$comment",
  "default",
  "description",
  "examples",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "maxItems",
  "maxLength",
  "maximum",
  "minItems",
  "minLength",
  "minimum",
  "multipleOf",
  "pattern",
  "title",
]);

// Keywords whose values are instance data rather than JSON subschemas.
const DATA_POSITION_KEYS: ReadonlySet<string> = new Set(["const", "default", "enum", "examples"]);

// Keywords whose children are keyed by property/definition names rather than JSON Schema keywords.
const SCHEMA_MAP_KEYS: ReadonlySet<string> = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

// Discriminating / negated / conditional subschemas must stay intact because relaxing a branch
// can make mutually exclusive `oneOf` branches overlap or tighten `not`/`if` semantics.
const PRESERVED_VERBATIM_KEYS: ReadonlySet<string> = new Set([
  "else",
  "if",
  "not",
  "oneOf",
  "then",
]);

const cloneJson = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (!Predicate.isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cloneJson(v)]));
};

const encodePointerSegment = (segment: string): string =>
  segment.replace(/~/g, "~0").replace(/\//g, "~1");

const decodePointerSegment = (segment: string): string => {
  let uriDecoded = segment;
  try {
    uriDecoded = decodeURIComponent(segment);
  } catch {
    // Keep raw segment if percent-encoding is malformed.
  }
  return uriDecoded.replace(/~1/g, "/").replace(/~0/g, "~");
};

const pointerOf = (path: ReadonlyArray<string>): string =>
  path.length === 0 ? "#" : `#/${path.map(encodePointerSegment).join("/")}`;

const parseLocalPointer = (ref: string): ReadonlyArray<string> | null => {
  if (ref === "#") return [];
  if (!ref.startsWith("#/")) return null;
  return ref.slice(2).split("/").map(decodePointerSegment);
};

const resolveLocalPointer = (root: Json, segments: ReadonlyArray<string>): Json | undefined => {
  let current: Json = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) return undefined;
      const index = Number(segment);
      if (index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (Predicate.isObject(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
};

const collectLocalRefs = (node: Json, out: Set<string>, inKeywordPosition = true): void => {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectLocalRefs(item, out, true);
    }
    return;
  }
  if (!Predicate.isObject(node)) return;
  if (inKeywordPosition && typeof node.$ref === "string") {
    if (node.$ref === "#" || node.$ref.startsWith("#/")) {
      out.add(node.$ref);
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (inKeywordPosition && DATA_POSITION_KEYS.has(key)) continue;
    if (inKeywordPosition && SCHEMA_MAP_KEYS.has(key) && Predicate.isObject(value)) {
      for (const child of Object.values(value)) {
        collectLocalRefs(child, out, true);
      }
      continue;
    }
    collectLocalRefs(value, out, true);
  }
};

const buildProtectedPointers = (
  root: Json,
  initialRefs: ReadonlySet<string>,
): { readonly exactTargets: ReadonlySet<string>; readonly ancestorPaths: ReadonlySet<string> } => {
  const exactTargets = new Set<string>();
  const ancestorPaths = new Set<string>();
  const queue = [...initialRefs];

  while (queue.length > 0) {
    const rawRef = queue.pop()!;
    const segments = parseLocalPointer(rawRef);
    if (segments === null) continue;
    const canonical = pointerOf(segments);
    if (exactTargets.has(canonical)) continue;
    const target = resolveLocalPointer(root, segments);
    if (target === undefined) continue;

    exactTargets.add(canonical);
    for (let i = 0; i < segments.length; i += 1) {
      ancestorPaths.add(pointerOf(segments.slice(0, i)));
    }

    const nestedRefs = new Set<string>();
    collectLocalRefs(target, nestedRefs, true);
    for (const nested of nestedRefs) {
      queue.push(nested);
    }
  }

  return { exactTargets, ancestorPaths };
};

const isBareAnyOf = (value: Json): value is { readonly anyOf: ReadonlyArray<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// Gemini rejects tool schemas whose enums contain non-string literals (e.g. boolean `enum: [true]`).
const isNonStringEnum = (key: string, value: Json): boolean =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagOf = (branch: JsonObject, key: string): string | undefined => {
  if (!Array.isArray(branch.required) || !branch.required.includes(key)) return undefined;
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) &&
    Array.isArray(property.enum) &&
    property.enum.length === 1 &&
    typeof property.enum[0] === "string"
    ? property.enum[0]
    : undefined;
};

const ALLOWED_MERGED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "additionalProperties",
  "description",
  "patternProperties",
  "properties",
  "required",
  "title",
  "type",
]);

/**
 * Merges object branches into one schema only when every branch requires a distinct string `tag`,
 * carries no extra schema constraints (such as `oneOf`, `not`, `if`/`then`/`else`, `allOf`), and
 * is either closed (`additionalProperties: false`) or defines every union property key.
 */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject; required: ReadonlyArray<string> } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties) &&
      Array.isArray(branch.required) &&
      Object.keys(branch).every((key) => ALLOWED_MERGED_OBJECT_KEYS.has(key)),
  );
  if (objects.length !== branches.length) return undefined;

  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));
    return (
      values.every((value): value is string => value !== undefined) &&
      new Set(values).size === values.length
    );
  });
  if (tag === undefined) return undefined;

  const allPropertyNames = new Set<string>();
  for (const object of objects) {
    for (const name of Object.keys(object.properties)) {
      allPropertyNames.add(name);
    }
  }

  for (const object of objects) {
    const isClosed =
      object.additionalProperties === false && object.patternProperties === undefined;
    if (isClosed) continue;
    for (const name of allPropertyNames) {
      if (!Object.hasOwn(object.properties, name)) {
        return undefined;
      }
    }
  }

  const properties: JsonObject = {
    [tag]: { type: "string", enum: objects.map((object) => tagOf(object, tag)!) },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) {
        properties[name] = property;
      } else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property))) {
          properties[name] = { anyOf: [...options, property] };
        }
      }
    }
  }
  const [first = [], ...others] = objects.map((object) => object.required);
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const compactNode = (
  schema: Json,
  depth: number,
  maxDepth: number,
  path: ReadonlyArray<string>,
  exactTargets: ReadonlySet<string>,
  ancestorPaths: ReadonlySet<string>,
): Json => {
  const currentPointer = pointerOf(path);
  if (exactTargets.has(currentPointer)) {
    return cloneJson(schema);
  }

  if (Array.isArray(schema)) {
    return schema.map((item, index) =>
      compactNode(item, depth, maxDepth, [...path, String(index)], exactTargets, ancestorPaths),
    );
  }
  if (!Predicate.isObject(schema)) return schema;

  const isAncestorOfRef = ancestorPaths.has(currentPointer);
  const hasPreservedKeyword =
    schema.oneOf !== undefined || schema.not !== undefined || schema.if !== undefined;

  // Collapse nested object and array shapes past maxDepth into their base JSON Schema types,
  // unless a surviving `$ref` targets a descendant or the node carries discriminating keywords.
  if (depth >= maxDepth && !isAncestorOfRef && !hasPreservedKeyword) {
    if (schema.type === "object") return { type: "object" };
    if (schema.type === "array") return { type: "array" };
  }

  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    const childPath = [...path, key];
    const childPointer = pointerOf(childPath);

    if (key === "$defs" || key === "definitions") {
      if (exactTargets.has(childPointer)) {
        result[key] = cloneJson(value);
      } else if (ancestorPaths.has(childPointer) && Predicate.isObject(value)) {
        const keptEntries: Array<readonly [string, Json]> = [];
        for (const [defName, def] of Object.entries(value)) {
          const defPointer = pointerOf([...childPath, defName]);
          if (exactTargets.has(defPointer) || ancestorPaths.has(defPointer)) {
            keptEntries.push([defName, cloneJson(def)]);
          }
        }
        if (keptEntries.length > 0) {
          result[key] = Object.fromEntries(keptEntries);
        }
      }
      continue;
    }

    if (PRESERVED_VERBATIM_KEYS.has(key)) {
      result[key] = cloneJson(value);
      continue;
    }

    if (exactTargets.has(childPointer)) {
      result[key] = cloneJson(value);
      continue;
    }

    if (!ancestorPaths.has(childPointer)) {
      if (STRIPPED_OUTPUT_KEYS.has(key)) continue;
      if (key === "additionalProperties" && value === true) continue;
      if (isNonStringEnum(key, value)) continue;
    }

    if (DATA_POSITION_KEYS.has(key)) {
      result[key] = cloneJson(value);
      continue;
    }

    if (key === "properties" && Predicate.isObject(value)) {
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [
          name,
          compactNode(
            property,
            depth + 1,
            maxDepth,
            [...childPath, name],
            exactTargets,
            ancestorPaths,
          ),
        ]),
      );
    } else if (key === "items") {
      result[key] = compactNode(value, depth + 1, maxDepth, childPath, exactTargets, ancestorPaths);
    } else if (key === "anyOf" && Array.isArray(value)) {
      result[key] = value.map((branch, index) =>
        compactNode(
          branch,
          depth,
          maxDepth,
          [...childPath, String(index)],
          exactTargets,
          ancestorPaths,
        ),
      );
    } else if (SCHEMA_MAP_KEYS.has(key) && Predicate.isObject(value)) {
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, subschema]) => [
          name,
          compactNode(
            subschema,
            depth + 1,
            maxDepth,
            [...childPath, name],
            exactTargets,
            ancestorPaths,
          ),
        ]),
      );
    } else {
      result[key] = compactNode(value, depth + 1, maxDepth, childPath, exactTargets, ancestorPaths);
    }
  }

  const anyOfPointer = pointerOf([...path, "anyOf"]);
  if (
    Array.isArray(result.anyOf) &&
    !exactTargets.has(anyOfPointer) &&
    !ancestorPaths.has(anyOfPointer)
  ) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter(
        (branch, index, all) =>
          all.findIndex((other) => JSON.stringify(other) === JSON.stringify(branch)) === index,
      );
    const { anyOf: _anyOf, ...rest } = result;
    if (branches.length === 1) {
      const only = branches[0];
      result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
    } else {
      const merged = mergeTaggedObjects(branches);
      result = merged !== undefined ? { ...merged, ...rest } : { ...rest, anyOf: branches };
    }
  }

  return result;
};

const ensureRootObjectType = (schema: JsonObject): JsonObject => {
  if (schema.type !== undefined) return schema;
  if (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.length > 0 &&
    schema.anyOf.every((branch) => Predicate.isObject(branch) && branch.type === "object")
  ) {
    return { type: "object", ...schema };
  }
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.length > 0 &&
    schema.oneOf.every((branch) => Predicate.isObject(branch) && branch.type === "object")
  ) {
    return { type: "object", ...schema };
  }
  return schema;
};

/**
 * Compacts an advertised MCP tool `outputSchema` without mutating `inputSchema` or rejecting
 * valid `structuredContent`. Preserves `oneOf` discriminants, surviving `$ref` targets, and root `type: "object"`.
 */
export const nukoCompactOutputSchema = (
  schema: McpSchema.ToolOutputJson,
  options?: { readonly maxDepth?: number | undefined },
): McpSchema.ToolOutputJson => {
  const maxDepth = options?.maxDepth ?? 1;
  let exactTargets: ReadonlySet<string> = new Set();
  let ancestorPaths: ReadonlySet<string> = new Set();
  let compacted: Json = schema;

  for (let pass = 0; pass < 16; pass += 1) {
    compacted = compactNode(schema, 0, maxDepth, [], exactTargets, ancestorPaths);
    const survivingRefs = new Set<string>();
    collectLocalRefs(compacted, survivingRefs, true);
    if (survivingRefs.size === 0) break;
    const next = buildProtectedPointers(schema, survivingRefs);
    if (next.exactTargets.size === exactTargets.size) break;
    exactTargets = next.exactTargets;
    ancestorPaths = next.ancestorPaths;
  }

  return Predicate.isObject(compacted) ? ensureRootObjectType(compacted) : schema;
};

/** Spread helper for `McpSchema.Tool` construction so absent `outputSchema` stays omitted. */
export const nukoCompactOutputSchemaField = (
  schema: McpSchema.ToolOutputJson | undefined,
): { readonly outputSchema?: McpSchema.ToolOutputJson } =>
  schema === undefined ? {} : { outputSchema: nukoCompactOutputSchema(schema) };
