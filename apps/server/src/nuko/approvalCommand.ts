interface ShellWord {
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly expands: boolean;
}

interface ShellPart {
  readonly args: ShellWord[];
  readonly redirects: ShellWord[];
}

const SUBSTITUTION = /`|\$\(/u;
const EXPANSION = /[$*?[\]{}]/u;
const OPAQUE_WORD = /[\s|;&<>$`]/u;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su;
const EXEC_ENV =
  /^(?:PATH|HOME|XDG_.*|TMPDIR|TMP|TEMP|IFS|CDPATH|GLOBIGNORE|SHELL|SHELLOPTS|BASH.*|ENV|ZDOTDIR|FPATH|PS[0-4]|PROMPT_COMMAND|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|GIT_.*|PYTHON.*|RUBYOPT|RUBYLIB|PERL.*|PHP_INI_SCAN_DIR|PHPRC|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|NPM_CONFIG_.*|PNPM_.*|BUNDLE_.*|EDITOR|VISUAL|PAGER|LESS.*|SSH_.*|RSYNC_.*|MAKEFLAGS|MFLAGS|RUSTC.*|CARGO_.*)$/iu;

/** Read shell words with their source ranges so text can be kept out of path and credential checks. */
export function commandParts(command: string): ReadonlyArray<ShellPart> | undefined {
  if (SUBSTITUTION.test(command)) return undefined;
  const parts: ShellPart[] = [];
  let part: ShellPart = { args: [], redirects: [] };
  let word = "";
  let start: number | undefined;
  let expands = false;
  let redirect = false;
  const finish = (end: number) => {
    if (start === undefined) return;
    (redirect ? part.redirects : part.args).push({ value: word, start, end, expands });
    word = "";
    start = undefined;
    expands = false;
    redirect = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "<" || char === ">") {
      const next = command[index + 1];
      if (char === "<" && next === "<") return undefined;
      if (redirect && start === undefined) return undefined;
      if (start !== undefined && !redirect && /^\d+$/u.test(command.slice(start, index))) {
        word = "";
        start = undefined;
      }
      finish(index);
      if (part.args.length === 0) return undefined;
      if (next === "&" || (char === ">" && (next === ">" || next === "|"))) index += 1;
      redirect = true;
      continue;
    }
    if (/[;&|() \t\n]/u.test(char)) {
      finish(index);
      if (/[;&|()\n]/u.test(char)) {
        if (redirect) return undefined;
        if (part.args.length > 0) parts.push(part);
        part = { args: [], redirects: [] };
      }
      continue;
    }
    start ??= index;
    if (char === "'") {
      const close = command.indexOf("'", index + 1);
      if (close === -1) return undefined;
      word += command.slice(index + 1, close);
      index = close;
    } else if (char === '"') {
      let closed = false;
      for (index += 1; index < command.length; index += 1) {
        const inner = command[index]!;
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === "\\" && /[$`"\\]/u.test(command[index + 1] ?? "")) {
          index += 1;
          word += command[index];
        } else {
          if (inner === "$") expands = true;
          word += inner;
        }
      }
      if (!closed) return undefined;
    } else if (char === "\\") {
      const next = command[index + 1];
      if (next === undefined || next === "\n") return undefined;
      word += next;
      index += 1;
    } else {
      if (EXPANSION.test(char)) expands = true;
      word += char;
    }
  }
  finish(command.length);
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

export function readCommandPart(input: string, part: ShellPart) {
  let index = 0;
  let env = false;
  const values: string[] = [];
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
  const checked = words.filter((word) => !text.includes(word));
  if ([name, ...checked, ...part.redirects].some((word) => OPAQUE_WORD.test(word.value)))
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
    values,
    text,
  };
}
