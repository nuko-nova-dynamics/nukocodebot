/**
 * Fail-closed analyzer for `convex/schema.ts` diffs: distinguishes ASI-safe comment-only edits
 * and strictly additive pure-validator edits (new tables, optional fields, indexes) from anything
 * destructive, side-effecting, or unrecognized.
 */

import { holdsGuardedName } from "./jobCovers.ts";
import { moneyNamesIn } from "./moneyNames.ts";

export type ConvexSchemaSafety = "comment_only" | "additive" | "widened" | "unsafe";

type Token =
  | {
      readonly kind: "ident";
      readonly value: string;
      readonly newlineBefore: boolean;
      readonly spaceBefore: boolean;
    }
  | {
      readonly kind: "number";
      readonly value: string;
      readonly newlineBefore: boolean;
      readonly spaceBefore: boolean;
    }
  | {
      readonly kind: "string";
      readonly value: string;
      readonly newlineBefore: boolean;
      readonly spaceBefore: boolean;
    }
  | {
      readonly kind: "punct";
      readonly value: string;
      readonly newlineBefore: boolean;
      readonly spaceBefore: boolean;
    };

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/u.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/u.test(ch);
const COMPOUND_OPERATORS = [
  "...",
  "===",
  "!==",
  ">>>",
  "&&=",
  "||=",
  "??=",
  "**=",
  "<<=",
  ">>=",
  "=>",
  "++",
  "--",
  "&&",
  "||",
  "??",
  "?.",
  "==",
  "!=",
  "<=",
  ">=",
  "**",
  "<<",
  ">>",
  "+=",
  "-=",
  "*=",
  "%=",
  "&=",
  "|=",
  "^=",
] as const;

const tokenize = (source: string): ReadonlyArray<Token> | null => {
  const tokens: Array<Token> = [];
  let i = 0;
  const len = source.length;
  let sawNewline = false;
  let sawSpace = false;
  while (i < len) {
    const ch = source[i]!;
    if (ch === "\n") {
      sawNewline = true;
      sawSpace = false;
      i += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      sawSpace = true;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      if (close === -1) return null;
      if (source.slice(i + 2, close).includes("\n")) sawNewline = true;
      else sawSpace = true;
      i = close + 2;
      continue;
    }
    // Fail closed on regex literals / bare `/` so whitespace inside a regex can never be dropped.
    if (ch === "/") return null;
    const newlineBefore = sawNewline && tokens.length > 0;
    const spaceBefore = sawSpace && tokens.length > 0;
    sawNewline = false;
    sawSpace = false;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        // Fail closed on template literal expressions inside schema files.
        if (quote === "`" && source[i] === "$" && source[i + 1] === "{") return null;
        i += 1;
      }
      if (i >= len) return null;
      i += 1;
      tokens.push({ kind: "string", value: source.slice(start, i), newlineBefore, spaceBefore });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i]!)) i += 1;
      tokens.push({ kind: "ident", value: source.slice(start, i), newlineBefore, spaceBefore });
      continue;
    }
    if (/[0-9]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-zA-Z_.-]/u.test(source[i]!)) {
        if (source[i] === "-" && source[i - 1] !== "e" && source[i - 1] !== "E") break;
        i += 1;
      }
      tokens.push({ kind: "number", value: source.slice(start, i), newlineBefore, spaceBefore });
      continue;
    }
    const compound = COMPOUND_OPERATORS.find((op) => source.startsWith(op, i));
    if (compound !== undefined) {
      tokens.push({ kind: "punct", value: compound, newlineBefore, spaceBefore });
      i += compound.length;
      continue;
    }
    tokens.push({ kind: "punct", value: ch, newlineBefore, spaceBefore });
    i += 1;
  }
  return tokens;
};

/** Preserves line-break and compound-operator boundaries so ASI/operator edits never look comment-only. */
const normalizePreservingNewlines = (tokens: ReadonlyArray<Token>): string => {
  let out = "";
  let prevKind: Token["kind"] | null = null;
  for (const token of tokens) {
    const prevWord = prevKind === "ident" || prevKind === "number";
    const isWord = token.kind === "ident" || token.kind === "number";
    if (token.newlineBefore) {
      out += "\n";
    } else if ((prevWord && isWord) || (prevKind === "punct" && token.kind === "punct")) {
      out += " ";
    }
    out += token.value;
    prevKind = token.kind;
  }
  return out;
};

const findMatchingClose = (
  tokens: ReadonlyArray<Token>,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number => {
  if (tokens[openIndex]?.kind !== "punct" || tokens[openIndex]?.value !== openChar) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === openChar) depth += 1;
      else if (tok.value === closeChar) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
};

/** Splits top-level comma-separated arguments inside `(...)` or `[...]`. */
const splitTopLevelArgs = (
  tokens: ReadonlyArray<Token>,
  openIndex: number,
  closeIndex: number,
): ReadonlyArray<ReadonlyArray<Token>> | null => {
  const args: Array<ReadonlyArray<Token>> = [];
  let i = openIndex + 1;
  while (i < closeIndex) {
    const start = i;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (i < closeIndex) {
      const tok = tokens[i]!;
      if (tok.kind === "punct") {
        if (tok.value === "(") paren += 1;
        else if (tok.value === ")") paren -= 1;
        else if (tok.value === "{") brace += 1;
        else if (tok.value === "}") brace -= 1;
        else if (tok.value === "[") bracket += 1;
        else if (tok.value === "]") bracket -= 1;
        else if (tok.value === "," && paren === 0 && brace === 0 && bracket === 0) break;
      }
      if (paren < 0 || brace < 0 || bracket < 0) return null;
      i += 1;
    }
    if (paren !== 0 || brace !== 0 || bracket !== 0 || i === start) return null;
    args.push(tokens.slice(start, i));
    if (i < closeIndex) i += 1;
  }
  return args;
};

/** Splits an object literal (`{ k: v, ... }`) into a map of property key -> value tokens. */
const parseObjectProperties = (
  tokens: ReadonlyArray<Token>,
  openBrace: number,
  closeBrace: number,
): ReadonlyMap<string, ReadonlyArray<Token>> | null => {
  const props = new Map<string, ReadonlyArray<Token>>();
  let i = openBrace + 1;
  while (i < closeBrace) {
    const keyTok = tokens[i]!;
    if (keyTok.kind === "punct" && keyTok.value === "...") {
      const name = tokens[i + 1];
      const after = tokens[i + 2];
      const ends = i + 2 === closeBrace || (after?.kind === "punct" && after.value === ",");
      if (name?.kind !== "ident" || !ends || props.has(`...${name.value}`)) return null;
      props.set(`...${name.value}`, [name]);
      i += i + 2 === closeBrace ? 2 : 3;
      continue;
    }
    let key: string;
    if (keyTok.kind === "ident") {
      key = keyTok.value;
    } else if (keyTok.kind === "string") {
      const inner = keyTok.value.slice(1, -1);
      if (inner === "" || inner.includes("\\")) return null;
      key = inner;
    } else {
      return null;
    }
    if (props.has(key)) return null;
    const colon = tokens[i + 1];
    if (colon?.kind !== "punct" || colon.value !== ":") return null;
    const valStart = i + 2;
    let j = valStart;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (j < closeBrace) {
      const tok = tokens[j]!;
      if (tok.kind === "punct") {
        if (tok.value === "(") paren += 1;
        else if (tok.value === ")") paren -= 1;
        else if (tok.value === "{") brace += 1;
        else if (tok.value === "}") brace -= 1;
        else if (tok.value === "[") bracket += 1;
        else if (tok.value === "]") bracket -= 1;
        else if (tok.value === "," && paren === 0 && brace === 0 && bracket === 0) break;
      }
      if (paren < 0 || brace < 0 || bracket < 0) return null;
      j += 1;
    }
    if (paren !== 0 || brace !== 0 || bracket !== 0 || j === valStart) return null;
    props.set(key, tokens.slice(valStart, j));
    i = j < closeBrace ? j + 1 : j;
  }
  return props;
};

const isPrimitiveLiteral = (tokens: ReadonlyArray<Token>): boolean => {
  if (tokens.length === 1) {
    const tok = tokens[0]!;
    if (tok.kind === "string" || tok.kind === "number") return true;
    return (
      tok.kind === "ident" &&
      (tok.value === "true" || tok.value === "false" || tok.value === "null")
    );
  }
  if (
    tokens.length === 2 &&
    tokens[0]?.kind === "punct" &&
    tokens[0].value === "-" &&
    tokens[1]?.kind === "number"
  ) {
    return true;
  }
  return false;
};

/** Accepts strictly side-effect-free JSON-like literals (primitives, arrays, plain objects). */
const isPureLiteral = (tokens: ReadonlyArray<Token>): boolean => {
  if (tokens.length === 0) return false;
  if (isPrimitiveLiteral(tokens)) return true;
  const first = tokens[0]!;
  if (first.kind === "punct" && first.value === "[") {
    const close = findMatchingClose(tokens, 0, "[", "]");
    if (close !== tokens.length - 1) return false;
    const elems = splitTopLevelArgs(tokens, 0, close);
    return elems !== null && elems.every(isPureLiteral);
  }
  if (first.kind === "punct" && first.value === "{") {
    const close = findMatchingClose(tokens, 0, "{", "}");
    if (close !== tokens.length - 1) return false;
    const props = parseObjectProperties(tokens, 0, close);
    if (props === null) return false;
    for (const val of props.values()) {
      if (!isPureLiteral(val)) return false;
    }
    return true;
  }
  return false;
};

const ZERO_ARG_VALIDATORS = new Set([
  "string",
  "number",
  "boolean",
  "null",
  "bytes",
  "int64",
  "float64",
  "any",
]);
const SINGLE_VALIDATOR_WRAPPERS = new Set(["optional", "nullable", "array"]);

/** Accepts strictly side-effect-free Convex `v.*(...)` validator ASTs. */
const isPureValidator = (tokens: ReadonlyArray<Token>): boolean => {
  if (tokens.length === 1) return tokens[0]!.kind === "ident";
  if (tokens.length < 5) return false;
  if (
    tokens[0]?.kind !== "ident" ||
    tokens[0].value !== "v" ||
    tokens[1]?.kind !== "punct" ||
    tokens[1].value !== "." ||
    tokens[2]?.kind !== "ident" ||
    tokens[3]?.kind !== "punct" ||
    tokens[3].value !== "("
  ) {
    return false;
  }
  const close = findMatchingClose(tokens, 3, "(", ")");
  if (close !== tokens.length - 1) return false;
  const method = tokens[2].value;
  const args = splitTopLevelArgs(tokens, 3, close);
  if (args === null) return false;
  if (ZERO_ARG_VALIDATORS.has(method)) return args.length === 0;
  if (method === "id")
    return args.length === 1 && args[0]!.length === 1 && args[0]![0]?.kind === "string";
  if (method === "literal") return args.length === 1 && isPrimitiveLiteral(args[0]!);
  if (SINGLE_VALIDATOR_WRAPPERS.has(method)) return args.length === 1 && isPureValidator(args[0]!);
  if (method === "record") {
    return args.length === 2 && isPureValidator(args[0]!) && isPureValidator(args[1]!);
  }
  if (method === "union") return args.length >= 1 && args.every(isPureValidator);
  if (method === "object") {
    if (args.length !== 1) return false;
    const arg = args[0]!;
    if (arg[0]?.kind !== "punct" || arg[0].value !== "{") return false;
    const closeObj = findMatchingClose(arg, 0, "{", "}");
    if (closeObj !== arg.length - 1) return false;
    const props = parseObjectProperties(arg, 0, closeObj);
    if (props === null) return false;
    for (const val of props.values()) {
      if (!isPureValidator(val)) return false;
    }
    return true;
  }
  return false;
};

const isOptionalPureValidator = (tokens: ReadonlyArray<Token>): boolean =>
  tokens[2]?.kind === "ident" && tokens[2].value === "optional" && isPureValidator(tokens);

const ALLOWED_INDEX_CHAINS = new Set(["index", "searchIndex", "vectorIndex"]);

interface ParsedIndexChain {
  readonly normalized: string;
  readonly pureArgs: boolean;
  readonly name: string | null;
}

interface ParsedDefineTable {
  readonly fields: ReadonlyMap<string, ReadonlyArray<Token>> | null;
  readonly chains: ReadonlyArray<ParsedIndexChain>;
}

const plainName = (tokens: ReadonlyArray<Token> | undefined): string | null => {
  const [token, ...more] = tokens ?? [];
  return token?.kind === "string" && more.length === 0 && !token.value.includes("\\")
    ? token.value.slice(1, -1)
    : null;
};

const parseDefineTable = (tokens: ReadonlyArray<Token>): ParsedDefineTable | null => {
  if (tokens.length < 3) return null;
  if (tokens[0]?.kind !== "ident" || tokens[0].value !== "defineTable") return null;
  if (tokens[1]?.kind !== "punct" || tokens[1].value !== "(") return null;
  const closeCall = findMatchingClose(tokens, 1, "(", ")");
  if (closeCall === -1) return null;

  let fields: ReadonlyMap<string, ReadonlyArray<Token>> | null = null;
  if (tokens[2]?.kind === "punct" && tokens[2].value === "{") {
    const closeObj = findMatchingClose(tokens, 2, "{", "}");
    const nextAfterObj = closeObj + 1;
    const onlyObjectArg =
      closeObj !== -1 &&
      (nextAfterObj === closeCall ||
        (tokens[nextAfterObj]?.kind === "punct" &&
          tokens[nextAfterObj]?.value === "," &&
          nextAfterObj + 1 === closeCall));
    if (onlyObjectArg) {
      fields = parseObjectProperties(tokens, 2, closeObj);
    }
  }

  const chains: Array<ParsedIndexChain> = [];
  let cursor = closeCall + 1;
  while (cursor < tokens.length) {
    if (tokens[cursor]?.kind !== "punct" || tokens[cursor]?.value !== ".") return null;
    const method = tokens[cursor + 1];
    if (method?.kind !== "ident" || !ALLOWED_INDEX_CHAINS.has(method.value)) return null;
    const openArg = cursor + 2;
    if (tokens[openArg]?.kind !== "punct" || tokens[openArg]?.value !== "(") return null;
    const closeArg = findMatchingClose(tokens, openArg, "(", ")");
    if (closeArg === -1) return null;
    const args = splitTopLevelArgs(tokens, openArg, closeArg);
    const pureArgs = args !== null && args.length >= 1 && args.every(isPureLiteral);
    chains.push({
      normalized: normalizePreservingNewlines(tokens.slice(cursor, closeArg + 1)),
      pureArgs,
      name: plainName(args?.[0]),
    });
    cursor = closeArg + 1;
  }
  return { fields, chains };
};

const unclearIndexNames = ({ chains }: ParsedDefineTable): boolean =>
  chains.some(({ name }) => name === null) ||
  new Set(chains.map(({ name }) => name)).size < chains.length;

const addsBeforeSpreads = (
  base: ReadonlyMap<string, unknown>,
  head: ReadonlyMap<string, unknown>,
): boolean => {
  const kept = [...head.keys()].filter((key) => base.has(key));
  if (![...base.keys()].some((key) => key.startsWith("..."))) return true;
  if (kept.join("\n") !== [...base.keys()].join("\n")) return false;
  const firstSpread = [...head.keys()].findIndex((key) => key.startsWith("..."));
  return [...head.keys()].every((key, index) => base.has(key) || index < firstSpread);
};

const readsOtherCode = (...sides: ReadonlyArray<ReadonlyArray<Token>>): boolean =>
  sides.some((tokens) =>
    tokens.some(
      ({ kind, value }, index) =>
        value === "..." ||
        (kind === "ident" &&
          !["v", "true", "false", "null"].includes(value) &&
          tokens[index - 1]?.value !== "." &&
          tokens[index + 1]?.value !== ":"),
    ),
  );

const addsOnlyOptionalFields = (
  base: ReadonlyMap<string, ReadonlyArray<Token>>,
  head: ReadonlyMap<string, ReadonlyArray<Token>>,
  mayWiden: boolean,
): boolean =>
  addsBeforeSpreads(base, head) &&
  [...base].every(([name, tokens]) => {
    const now = head.get(name);
    if (now === undefined) return false;
    const widens = mayWiden && !addsToValidator(tokens, now, false);
    const said = [name, ...tokens, ...now]
      .map((part) => (typeof part === "string" ? part : part.value))
      .join(" ");
    if (widens && (moneyNamesIn(said) > 0 || holdsGuardedName(said) || readsOtherCode(tokens, now)))
      return false;
    return addsToValidator(tokens, now, mayWiden);
  }) &&
  [...head].every(([name, tokens]) => base.has(name) || isOptionalPureValidator(tokens));

const wrappedValidator = (tokens: ReadonlyArray<Token>) => {
  const method = tokens[2]?.value ?? "";
  return tokens[0]?.value === "v" &&
    tokens[1]?.value === "." &&
    (method === "object" || method === "union" || SINGLE_VALIDATOR_WRAPPERS.has(method)) &&
    findMatchingClose(tokens, 3, "(", ")") === tokens.length - 1
    ? { method, args: splitTopLevelArgs(tokens, 3, tokens.length - 1) }
    : null;
};

const flat = (tokens: ReadonlyArray<Token>) => tokens.map(({ value }) => value).join(" ");

const addsToValidator = (
  base: ReadonlyArray<Token>,
  head: ReadonlyArray<Token>,
  mayWiden: boolean,
): boolean => {
  if (normalizePreservingNewlines(base) === normalizePreservingNewlines(head)) return true;
  const before = wrappedValidator(base);
  const after = wrappedValidator(head);
  if (mayWiden && after?.method === "optional" && before?.method !== "optional")
    return after.args?.length === 1 && addsToValidator(base, after.args[0]!, mayWiden);
  if (before?.method === "union" || after?.method === "union") {
    const choices = new Set(before?.method === "union" ? before.args?.map(flat) : [flat(base)]);
    const now = after?.method === "union" ? after.args : null;
    return (
      mayWiden &&
      choices.size > 0 &&
      now != null &&
      now.every((choice) => choices.has(flat(choice)) || isPureValidator(choice)) &&
      [...choices].every((choice) => now.some((tokens) => flat(tokens) === choice))
    );
  }
  const inner = before?.args?.[0];
  const now = after?.args?.[0];
  if (before?.method !== after?.method || inner === undefined || now === undefined) return false;
  if (before?.args?.length !== 1 || after?.args?.length !== 1) return false;
  if (before.method !== "object") return addsToValidator(inner, now, mayWiden);
  if (inner[0]?.value !== "{" || now[0]?.value !== "{") return false;
  const fields = parseObjectProperties(inner, 0, inner.length - 1);
  const nowFields = parseObjectProperties(now, 0, now.length - 1);
  return (
    fields !== null && nowFields !== null && addsOnlyOptionalFields(fields, nowFields, mayWiden)
  );
};

const SCHEMA_NAMES = new Set(["v", "defineSchema", "defineTable"]);

const splitImports = (tokens: ReadonlyArray<Token>) => {
  const names = new Set<string>();
  const rest: Array<Token> = [];
  let i = 0;
  while (i < tokens.length) {
    const open = tokens[i + 1];
    const close =
      tokens[i]?.value === "import" && open?.kind === "punct" && open.value === "{"
        ? findMatchingClose(tokens, i + 1, "{", "}")
        : -1;
    const from = tokens[close + 2];
    if (close === -1 || tokens[close + 1]?.value !== "from" || from?.kind !== "string") {
      rest.push(tokens[i]!);
      i += 1;
      continue;
    }
    const listed = splitTopLevelArgs(tokens, i + 1, close);
    if (listed === null || listed.length === 0) return null;
    for (const name of listed)
      names.add(`${name.map(({ value }) => value).join(" ")} from ${from.value.slice(1, -1)}`);
    i = close + 3;
    if (tokens[i]?.value === ";") i += 1;
  }
  return { names, rest: normalizePreservingNewlines(rest).trim() };
};

const onlyAddsImports = (base: ReadonlyArray<Token>, head: ReadonlyArray<Token>): boolean => {
  const before = splitImports(base);
  const after = splitImports(head);
  return (
    before !== null &&
    after !== null &&
    before.rest === after.rest &&
    [...before.names].every((name) => after.names.has(name)) &&
    [...after.names].every(
      (name) =>
        before.names.has(name) || !SCHEMA_NAMES.has(name.split(" from ")[0]!.split(" ").at(-1)!),
    )
  );
};

interface ParsedSchema {
  readonly prefix: ReadonlyArray<Token>;
  readonly suffix: string;
  readonly tables: ReadonlyMap<string, ReadonlyArray<Token>>;
}

const parseDefineSchema = (tokens: ReadonlyArray<Token>): ParsedSchema | null => {
  let schemaCallIndex = -1;
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (
      tokens[i]?.kind === "ident" &&
      tokens[i]?.value === "defineSchema" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      if (schemaCallIndex !== -1) return null;
      schemaCallIndex = i;
    }
  }
  if (schemaCallIndex === -1) return null;
  const openBrace = schemaCallIndex + 2;
  if (tokens[openBrace]?.kind !== "punct" || tokens[openBrace]?.value !== "{") return null;
  const closeBrace = findMatchingClose(tokens, openBrace, "{", "}");
  if (closeBrace === -1) return null;
  const tables = parseObjectProperties(tokens, openBrace, closeBrace);
  if (tables === null) return null;
  return {
    prefix: tokens.slice(0, openBrace),
    suffix: normalizePreservingNewlines(tokens.slice(closeBrace + 1)),
    tables,
  };
};

export const classifyConvexSchemaDiff = (
  baseText: string,
  headText: string,
): ConvexSchemaSafety => {
  const baseTokens = tokenize(baseText);
  const headTokens = tokenize(headText);
  if (baseTokens === null || headTokens === null) return "unsafe";
  if (normalizePreservingNewlines(baseTokens) === normalizePreservingNewlines(headTokens)) {
    return "comment_only";
  }

  const names = (tokens: ReadonlyArray<Token>) =>
    moneyNamesIn(tokens.map(({ value }) => value).join(" "));
  const secretNames = (tokens: ReadonlyArray<Token>) =>
    tokens.filter(({ value }) => holdsGuardedName(value)).length;
  const escaped = (tokens: ReadonlyArray<Token>) =>
    tokens.filter(({ kind, value }) => kind === "string" && value.includes("\\")).length;
  if (names(headTokens) !== names(baseTokens)) return "unsafe";
  if (escaped(headTokens) !== escaped(baseTokens)) return "unsafe";

  const baseSchema = parseDefineSchema(baseTokens);
  const headSchema = parseDefineSchema(headTokens);
  if (baseSchema === null || headSchema === null) return "unsafe";
  if (
    !onlyAddsImports(baseSchema.prefix, headSchema.prefix) ||
    baseSchema.suffix !== headSchema.suffix ||
    !addsBeforeSpreads(baseSchema.tables, headSchema.tables)
  ) {
    return "unsafe";
  }

  let widened = false;
  for (const [tableName, baseTableTokens] of baseSchema.tables) {
    const headTableTokens = headSchema.tables.get(tableName);
    if (headTableTokens === undefined) return "unsafe";
    if (
      normalizePreservingNewlines(baseTableTokens) === normalizePreservingNewlines(headTableTokens)
    ) {
      continue;
    }
    if (moneyNamesIn(tableName) > 0) return "unsafe";

    const baseTable = parseDefineTable(baseTableTokens);
    const headTable = parseDefineTable(headTableTokens);
    if (baseTable === null || headTable === null) return "unsafe";
    if (baseTable.fields === null || headTable.fields === null) return "unsafe";

    let kept = 0;
    for (const chain of headTable.chains) {
      if (chain.normalized === baseTable.chains[kept]?.normalized) kept += 1;
      else if (!chain.pureArgs) return "unsafe";
    }
    if (kept < baseTable.chains.length || unclearIndexNames(headTable)) return "unsafe";

    if (!addsOnlyOptionalFields(baseTable.fields, headTable.fields, false)) {
      if (
        holdsGuardedName(tableName) ||
        !addsOnlyOptionalFields(baseTable.fields, headTable.fields, true)
      )
        return "unsafe";
      widened = true;
    }
  }

  for (const [tableName, headTableTokens] of headSchema.tables) {
    if (baseSchema.tables.has(tableName)) continue;
    const newTable = parseDefineTable(headTableTokens);
    if (newTable === null || newTable.fields === null) return "unsafe";
    if (!newTable.chains.every((chain) => chain.pureArgs) || unclearIndexNames(newTable))
      return "unsafe";
    for (const fieldTokens of newTable.fields.values()) {
      if (!isPureValidator(fieldTokens)) return "unsafe";
    }
  }

  if (!widened) return "additive";
  return secretNames(headTokens) === secretNames(baseTokens) ? "widened" : "unsafe";
};
