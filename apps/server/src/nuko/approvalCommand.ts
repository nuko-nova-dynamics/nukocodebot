interface ShellWord {
  readonly value: string;
  readonly canonical: string;
  readonly start: number;
  readonly end: number;
  readonly expands: boolean;
  readonly operator?: string | undefined;
}

interface ShellPart {
  readonly args: ShellWord[];
  readonly redirects: ShellWord[];
  prefix?: string | undefined;
  separator?: string | undefined;
}

const SUBSTITUTION = /`|\$\(/u;
const EXPANSION = /[$*?[\]{}]/u;
const GLOB_VAR_EXPANSION = /[$*?[\]]/u;
const BRACKET_SPECIAL = /[-!^:=.]/u;
const BASH_BRACE_SEQUENCE = /^(?:-?\d+\.\.-?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.-?\d+)?$/u;
const OPAQUE_WORD = /[\s|;&<>$`]/u;
export const SAFE_HTTP_METADATA_HEADER = /^(?:referer|origin|user-agent|link):[ \t]*[^\r\n\0]*$/iu;

const CURL_SHORT_VALUE_FLAGS = new Set([
  "A",
  "b",
  "c",
  "C",
  "d",
  "D",
  "e",
  "E",
  "F",
  "H",
  "K",
  "m",
  "o",
  "P",
  "Q",
  "r",
  "t",
  "T",
  "u",
  "U",
  "w",
  "x",
  "X",
  "y",
  "Y",
  "z",
]);

/**
 * Inspects a curl short-option token (e.g. `-H`, `-sH`, `-sHReferer:...`, `-AHTTPie`) while
 * respecting value-taking short flags so `-AHTTPie` is not misread as `-H`.
 */
export function parseCurlShortHeaderOption(
  word: string,
):
  | { readonly kind: "none"; readonly consumesNext: boolean }
  | { readonly kind: "next" }
  | { readonly kind: "attached"; readonly value: string } {
  if (!word.startsWith("-") || word.startsWith("--") || word.length < 2) {
    return { kind: "none", consumesNext: false };
  }
  for (let j = 1; j < word.length; j += 1) {
    const ch = word[j]!;
    if (ch === "H") {
      const rest = word.slice(j + 1);
      return rest === "" ? { kind: "next" } : { kind: "attached", value: rest };
    }
    if (CURL_SHORT_VALUE_FLAGS.has(ch)) {
      return { kind: "none", consumesNext: j === word.length - 1 };
    }
  }
  return { kind: "none", consumesNext: false };
}
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su;
const EXEC_ENV =
  /^(?:PATH|HOME|XDG_.*|TMPDIR|TMP|TEMP|IFS|CDPATH|GLOBIGNORE|SHELL|SHELLOPTS|BASH.*|ENV|ZDOTDIR|FPATH|PS[0-4]|PROMPT_COMMAND|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|GIT_.*|PYTHON.*|RUBYOPT|RUBYLIB|PERL.*|PHP_INI_SCAN_DIR|PHPRC|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|NPM_CONFIG_.*|PNPM_.*|BUNDLE_.*|EDITOR|VISUAL|PAGER|LESS.*|SSH_.*|RSYNC_.*|MAKEFLAGS|MFLAGS|RUSTC.*|CARGO_.*|WGETRC|CURL_HOME)$/iu;

/**
 * Replaces POSIX unquoted `# ...` shell comments (up to, not including, `\n`) with spaces so
 * character offsets stay aligned with the original command. Returns undefined on unclosed quotes,
 * ANSI-C `$'...'` quoting, heredocs (`<<`), or line-continuation escapes so callers fail closed.
 */
export function stripUnquotedShellComments(command: string): string | undefined {
  let out = "";
  let inWord = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "#") {
      if (!inWord) {
        while (index < command.length && command[index] !== "\n") {
          out += " ";
          index += 1;
        }
        if (index < command.length) out += "\n";
        inWord = false;
        continue;
      }
      out += char;
      continue;
    }
    if (char === "'") {
      inWord = true;
      const close = command.indexOf("'", index + 1);
      if (close === -1) return undefined;
      out += command.slice(index, close + 1);
      index = close;
      continue;
    }
    if (char === '"') {
      inWord = true;
      out += char;
      let closed = false;
      for (index += 1; index < command.length; index += 1) {
        const inner = command[index]!;
        if (inner === '"') {
          out += inner;
          closed = true;
          break;
        }
        if (inner === "\\") {
          const next = command[index + 1];
          if (next === undefined || next === "\n") return undefined;
          out += inner + next;
          index += 1;
        } else {
          out += inner;
        }
      }
      if (!closed) return undefined;
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (next === undefined || next === "\n") return undefined;
      inWord = true;
      out += char + next;
      index += 1;
      continue;
    }
    if (char === "$" && command[index + 1] === "'") return undefined;
    if (char === "<" && command[index + 1] === "<") return undefined;
    if (/[;&|()<> \t\n]/u.test(char)) {
      inWord = false;
      out += char;
      continue;
    }
    inWord = true;
    out += char;
  }
  return out;
}

interface ShellCharSegment {
  readonly ch: string;
  readonly quoted: boolean;
  readonly doubleQuotedDollar?: true;
}

/**
 * Canonicalizes a shell word for decline fingerprinting, preserving active globs, POSIX bracket
 * classes (including leading `]` and nested `[:class:]`), and Bash brace sequences/comma lists.
 */
function canonicalizeShellWord(segments: ReadonlyArray<ShellCharSegment>): string {
  const active = new Array<boolean>(segments.length).fill(false);

  // Pass 1: Bash brace expansions (sequences and comma lists).
  const openBraces: Array<number> = [];
  const bracePairs: Array<{ readonly open: number; readonly close: number }> = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.quoted) continue;
    if (seg.ch === "{") {
      openBraces.push(i);
    } else if (seg.ch === "}" && openBraces.length > 0) {
      bracePairs.push({ open: openBraces.pop()!, close: i });
    }
  }
  for (const { open, close } of bracePairs) {
    let allUnquoted = true;
    let inner = "";
    let depth = 0;
    const topCommas: Array<number> = [];
    for (let i = open + 1; i < close; i += 1) {
      const seg = segments[i]!;
      if (seg.quoted) {
        allUnquoted = false;
      } else if (seg.ch === "{") {
        depth += 1;
      } else if (seg.ch === "}" && depth > 0) {
        depth -= 1;
      } else if (seg.ch === "," && depth === 0) {
        topCommas.push(i);
      }
      inner += seg.ch;
    }
    if (topCommas.length > 0) {
      active[open] = true;
      active[close] = true;
      for (const idx of topCommas) active[idx] = true;
    } else if (allUnquoted && BASH_BRACE_SEQUENCE.test(inner)) {
      for (let i = open; i <= close; i += 1) active[i] = true;
    }
  }

  // Pass 2: globs, variables, and POSIX bracket expressions (with nested `[:...:]` / `[....]` / `[=...=]`).
  // Runs after quote removal in Bash, so empty-quote markers (`ch === ""`) are skipped.
  // bracketState: 0 = outside, 1 = just saw `[`, 2 = saw `[!`/`[^`, 3 = inside body where `]` closes.
  const nonEmpty: Array<number> = [];
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]!.ch !== "") nonEmpty.push(i);
  }
  let bracketState: 0 | 1 | 2 | 3 = 0;
  let subClassDelim: ":" | "." | "=" | null = null;
  let subClassStart = -1;
  let subClassAllUnquoted = true;
  for (let pos = 0; pos < nonEmpty.length; pos += 1) {
    const i = nonEmpty[pos]!;
    const seg = segments[i]!;
    if (seg.quoted) {
      if (subClassDelim !== null) {
        subClassAllUnquoted = false;
        continue;
      }
      if (seg.doubleQuotedDollar) active[i] = true;
      if (bracketState === 1 || bracketState === 2) {
        bracketState = 3;
      }
      continue;
    }
    const ch = seg.ch;
    const nextIdx = pos + 1 < nonEmpty.length ? nonEmpty[pos + 1]! : -1;
    const nextSeg = nextIdx === -1 ? undefined : segments[nextIdx];
    if (subClassDelim !== null) {
      if (ch === subClassDelim && nextSeg !== undefined && !nextSeg.quoted && nextSeg.ch === "]") {
        if (subClassAllUnquoted) {
          for (let p = subClassStart; p <= pos + 1; p += 1) active[nonEmpty[p]!] = true;
        }
        subClassDelim = null;
        subClassStart = -1;
        pos += 1;
      }
      continue;
    }
    if (
      bracketState > 0 &&
      ch === "[" &&
      nextSeg !== undefined &&
      !nextSeg.quoted &&
      (nextSeg.ch === ":" || nextSeg.ch === "." || nextSeg.ch === "=")
    ) {
      subClassDelim = nextSeg.ch as ":" | "." | "=";
      subClassStart = pos;
      subClassAllUnquoted = true;
      if (bracketState === 1 || bracketState === 2) bracketState = 3;
      pos += 1;
      continue;
    }
    if (GLOB_VAR_EXPANSION.test(ch) || (bracketState > 0 && BRACKET_SPECIAL.test(ch))) {
      active[i] = true;
    }
    if (bracketState === 0) {
      if (ch === "[") bracketState = 1;
    } else if (bracketState === 1) {
      bracketState = ch === "!" || ch === "^" ? 2 : 3;
    } else if (bracketState === 2) {
      bracketState = 3;
    } else if (ch === "]") {
      bracketState = 0;
    }
  }

  let out = "";
  for (let i = 0; i < segments.length; i += 1) {
    const ch = segments[i]!.ch;
    if (ch === "") continue;
    if (active[i]) out += `\u0001${ch}`;
    else out += ch === "\u0001" ? "\u0001\u0000" : ch;
  }
  return out;
}

/** Read shell words with their source ranges so text can be kept out of path and credential checks. */
export function commandParts(command: string): ReadonlyArray<ShellPart> | undefined {
  const cleaned = stripUnquotedShellComments(command);
  if (cleaned === undefined || SUBSTITUTION.test(cleaned)) return undefined;
  const parts: ShellPart[] = [];
  let part: ShellPart = { args: [], redirects: [] };
  let word = "";
  const segments: Array<ShellCharSegment> = [];
  let start: number | undefined;
  let expands = false;
  let redirect = false;
  let redirectOp = "";
  const pushSegments = (text: string, quoted: boolean) => {
    for (const ch of text) segments.push({ ch, quoted });
  };
  const finish = (end: number) => {
    if (start === undefined) return;
    const canonical = canonicalizeShellWord(segments);
    if (redirect) {
      part.redirects.push({ value: word, canonical, start, end, expands, operator: redirectOp });
    } else {
      part.args.push({ value: word, canonical, start, end, expands });
    }
    word = "";
    segments.length = 0;
    start = undefined;
    expands = false;
    redirect = false;
    redirectOp = "";
  };
  for (let index = 0; index < cleaned.length; index += 1) {
    const char = cleaned[index]!;
    if (char === "<" || char === ">") {
      const next = cleaned[index + 1];
      if (char === "<" && next === "<") return undefined;
      if (redirect && start === undefined) return undefined;
      let fdPrefix = "";
      if (start !== undefined && !redirect && /^\d+$/u.test(cleaned.slice(start, index))) {
        fdPrefix = cleaned.slice(start, index);
        word = "";
        segments.length = 0;
        start = undefined;
      }
      finish(index);
      if (part.args.length === 0) return undefined;
      let op = char;
      if (next === "&" || (char === ">" && (next === ">" || next === "|"))) {
        op += next;
        index += 1;
      }
      redirect = true;
      redirectOp = `${fdPrefix}${op}`;
      continue;
    }
    if (/[;&|() \t\n]/u.test(char)) {
      finish(index);
      if (/[;&|()\n]/u.test(char)) {
        if (redirect) return undefined;
        let separator = char;
        if ((char === "&" || char === "|") && cleaned[index + 1] === char) {
          separator = `${char}${char}`;
          index += 1;
        }
        if (part.args.length > 0) {
          part.separator = separator;
          parts.push(part);
        } else if (parts.length > 0) {
          const prev = parts.at(-1)!;
          prev.separator = `${prev.separator ?? ""}${separator}`;
        } else {
          part.prefix = `${part.prefix ?? ""}${separator}`;
          continue;
        }
        part = { args: [], redirects: [] };
      }
      continue;
    }
    start ??= index;
    if (char === "'") {
      const close = cleaned.indexOf("'", index + 1);
      if (close === -1) return undefined;
      const slice = cleaned.slice(index + 1, close);
      word += slice;
      if (slice.length === 0) segments.push({ ch: "", quoted: true });
      else pushSegments(slice, true);
      index = close;
    } else if (char === '"') {
      let closed = false;
      const beforeSegments = segments.length;
      for (index += 1; index < cleaned.length; index += 1) {
        const inner = cleaned[index]!;
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === "\\" && /[$`"\\]/u.test(cleaned[index + 1] ?? "")) {
          index += 1;
          const escaped = cleaned[index]!;
          word += escaped;
          segments.push({ ch: escaped, quoted: true });
        } else {
          if (inner === "$") {
            expands = true;
            segments.push({ ch: inner, quoted: true, doubleQuotedDollar: true });
          } else {
            segments.push({ ch: inner, quoted: true });
          }
          word += inner;
        }
      }
      if (!closed) return undefined;
      if (segments.length === beforeSegments) segments.push({ ch: "", quoted: true });
    } else if (char === "\\") {
      const next = cleaned[index + 1];
      if (next === undefined || next === "\n") return undefined;
      word += next;
      segments.push({ ch: next, quoted: true });
      index += 1;
    } else {
      if (EXPANSION.test(char)) expands = true;
      segments.push({ ch: char, quoted: false });
      word += char;
    }
  }
  finish(cleaned.length);
  if (redirect) return undefined;
  if (part.args.length > 0) parts.push(part);
  return parts;
}

export const commandWords = (command: string) =>
  commandParts(command)?.flatMap((part) => part.args.map((word) => word.value));

const GIT_MESSAGE_FLAGS: Readonly<Record<string, string>> = {
  commit: "ansqv",
  tag: "asf",
  merge: "nq",
  stash: "akupq",
  notes: "f",
  revert: "ns",
};
const GIT_BOOLEAN_OPTIONS =
  /^--(?:all|amend|annotate|autostash|force|include-untracked|keep-index|no-commit|no-edit|no-verify|quiet|signoff|verbose)$/u;

function gitMessageWords(words: ReadonlyArray<ShellWord>): readonly ShellWord[] {
  const subcommand = words[0]?.value ?? "";
  const flags = GIT_MESSAGE_FLAGS[subcommand];
  if (typeof flags !== "string" || words.some((word) => word.expands)) return [];
  let index = 1;
  if (subcommand === "notes" || subcommand === "stash") {
    const operation = words[index]?.value ?? "";
    const supported = subcommand === "notes" ? ["add", "append"] : ["push", "save"];
    if (supported.includes(operation)) index += 1;
    else if (subcommand === "notes" || !operation.startsWith("-")) return [];
  }
  const shortMessageFlag = new RegExp(`^-[${flags}]*m`, "u");
  const booleanShortFlags = new RegExp(`^-[${flags}]+$`, "u");
  const text: ShellWord[] = [];
  for (; index < words.length; index += 1) {
    const word = words[index]!;
    if (word.value === "--") break;
    if (!word.value.startsWith("-")) continue;
    const shortMessage = shortMessageFlag.exec(word.value);
    if (word.value === "--message" || shortMessage?.[0] === word.value) {
      const value = words[(index += 1)];
      if (value !== undefined) text.push(value);
    } else if (word.value.startsWith("--message=") || shortMessage !== null) {
      text.push(word);
    } else if (!GIT_BOOLEAN_OPTIONS.test(word.value) && !booleanShortFlags.test(word.value)) {
      // Unknown options may consume the following word, including one that looks like an option.
      break;
    }
  }
  return text;
}

/**
 * Validates every `-H` / `--header` operand on `curl`/`wget` uniformly with its shell `expands`
 * flag. Rejects non-metadata headers (even compact ones like `X-Trace:demo`) and any expanding or
 * substituting header value, returning the validated literal metadata words that may carry spaces
 * or RFC header punctuation (such as `Link: <...>; rel=next` or `User-Agent: ... (...)`).
 */
function validateCurlWgetMetadataHeaders(
  program: string,
  words: ReadonlyArray<ShellWord>,
): ReadonlySet<ShellWord> | undefined {
  const allowed = new Set<ShellWord>();
  if (program !== "curl" && program !== "wget") return allowed;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word.value === "--") break;
    if (word.value.startsWith("--")) {
      const eq = word.value.indexOf("=");
      const optName = eq === -1 ? word.value : word.value.slice(0, eq);
      // GNU Wget resolves unambiguous prefixes of `--header` (`--he`, `--hea`, `--head`, `--heade`),
      // and older curl (<=8.5) resolves `--heade`, while curl defines exact `--head` (`-I`) as HTTP HEAD.
      if (
        optName !== "--header" &&
        !(program === "curl" && optName === "--head") &&
        optName.length >= 3 &&
        "--header".startsWith(optName)
      ) {
        return undefined;
      }
      if (optName === "--header") {
        if (eq === -1) {
          const next = words[i + 1];
          if (
            next === undefined ||
            next.expands ||
            SUBSTITUTION.test(next.value) ||
            !SAFE_HTTP_METADATA_HEADER.test(next.value)
          ) {
            return undefined;
          }
          allowed.add(next);
          i += 1;
        } else {
          const attachedValue = word.value.slice(eq + 1);
          if (
            word.expands ||
            SUBSTITUTION.test(word.value) ||
            !SAFE_HTTP_METADATA_HEADER.test(attachedValue)
          ) {
            return undefined;
          }
          allowed.add(word);
        }
      }
      continue;
    }
    if (program === "curl") {
      const parsed = parseCurlShortHeaderOption(word.value);
      if (parsed.kind === "next") {
        const next = words[i + 1];
        if (
          next === undefined ||
          next.expands ||
          SUBSTITUTION.test(next.value) ||
          !SAFE_HTTP_METADATA_HEADER.test(next.value)
        ) {
          return undefined;
        }
        allowed.add(next);
        i += 1;
      } else if (parsed.kind === "attached") {
        if (
          word.expands ||
          SUBSTITUTION.test(word.value) ||
          !SAFE_HTTP_METADATA_HEADER.test(parsed.value)
        ) {
          return undefined;
        }
        allowed.add(word);
      } else if (parsed.consumesNext) {
        i += 1;
      }
    }
  }
  return allowed;
}

export function readCommandPart(input: string, part: ShellPart) {
  let index = 0;
  let env = false;
  const values: string[] = [];
  const assignments: Array<{ readonly key: string; readonly value: string }> = [];
  for (; index < part.args.length; index += 1) {
    const word = part.args[index]!;
    if (!env && word.value === "env") {
      env = true;
      if (!ASSIGNMENT.test(part.args[index + 1]?.value ?? "")) return undefined;
      continue;
    }
    const assignment = ASSIGNMENT.exec(word.value);
    if (assignment === null) break;
    const key = assignment[1]!;
    const value = assignment[2]!;
    if (
      (!env && !input.slice(word.start, word.end).startsWith(key + "=")) ||
      EXEC_ENV.test(key) ||
      word.expands ||
      OPAQUE_WORD.test(value)
    )
      return undefined;
    assignments.push({ key, value });
    values.push(...value.split(/[:=]/u).filter(Boolean));
  }
  const [name, ...words] = part.args.slice(index);
  if (name === undefined || !name.value || name.value.startsWith("-") || name.value.includes("="))
    return undefined;

  if (name.value === "printf") {
    const format = words[words[0]?.value === "--" ? 1 : 0]?.value ?? "";
    if (format.startsWith("-") || /%(?:[\d$#0 +.'*-]|[hlLjzt])*n/u.test(format)) return undefined;
  }

  const text =
    name.value === "echo" || name.value === "printf"
      ? words
      : name.value === "git"
        ? gitMessageWords(words)
        : [];
  if (text.some((word) => word.expands || SUBSTITUTION.test(word.value))) return undefined;
  const program = name.value.split("/").at(-1) ?? name.value;
  const allowedHeaders = validateCurlWgetMetadataHeaders(program, words);
  if (allowedHeaders === undefined) return undefined;
  const checked = words.filter((word) => !text.includes(word));
  if (
    [name, ...part.redirects].some((word) => OPAQUE_WORD.test(word.value)) ||
    checked.some((word) => OPAQUE_WORD.test(word.value) && !allowedHeaders.has(word))
  )
    return undefined;

  return {
    name: name.value,
    invocation:
      index > 0
        ? {
            start: name.start,
            end: Math.max(part.args.at(-1)!.end, part.redirects.at(-1)?.end ?? 0),
          }
        : undefined,
    words: checked.map((word) => word.value),
    redirects: part.redirects.map((word) => word.value),
    assignments,
    values,
    text,
  };
}
