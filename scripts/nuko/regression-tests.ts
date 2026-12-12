// Shared parsing for regression test files (`*.regression.test.ts`), used by the
// deletion guard and the suite runner. See docs/nuko/regression-suite.md.

export const REGRESSION_FILE = /\.regression\.test\.[cm]?[jt]sx?$/;

/** A fix PR number (`#563`) or a fix commit's short or full SHA. */
const TAG_SOURCE = String.raw`#\d+|[0-9a-f]{7,40}`;
const TITLE_TAG = new RegExp(String.raw`^(${TAG_SOURCE})(?![0-9A-Za-z])`);
const WAIVER_LINE = new RegExp(
  String.raw`^\s*Regression-waiver:\s*(${TAG_SOURCE})(?![0-9A-Za-z])\s+(\S.*?)\s*$`,
  "i",
);
const KNOWN_FAILURE = /known failure/i;
// `it(`, `test(`, `it.effect(`, `it.fails(`, `it.skip(`, `test.skipIf(x)(`, `xit(` ...
// followed by a quoted title. Titles with escaped quotes are rare enough to ignore.
const TEST_CALL =
  /(?<![\w.$])(it|test|xit|xtest)((?:\s*\.\s*[A-Za-z_$][\w$]*(?:\s*\([^()]*\))?)*)\s*\(\s*(["'`])((?:(?!\3)[^\\]|\\.)*)\3/g;
const DISABLING_MODIFIER = /\.\s*(skip|todo|skipIf|runIf)\b/;
const RULE_SUPPRESSION =
  /oxlint-disable(?:-next-line|-line)?\b[^\n]*t3code\/regression-test-conventions[^\n]*/g;

export interface RegressionTest {
  readonly title: string;
  /** The PR (`#563`) or commit tag the title starts with, if any. */
  readonly tag: string | undefined;
  /** Registered with `.skip`, `.todo`, `.skipIf`, `.runIf`, `xit` or `xtest`. */
  readonly disabled: boolean;
}

export const tagOf = (title: string): string | undefined => TITLE_TAG.exec(title)?.[1];

export const isKnownFailureTitle = (title: string) => KNOWN_FAILURE.test(title);

const REGEX_AFTER_WORD =
  /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/** Whether a `/` after `code` starts a regular expression rather than a division. */
const startsRegex = (code: string) => {
  const before = code.trimEnd();
  // `</` closes a JSX tag; `x!` is TypeScript's non-null assertion, so `x! / 2` divides.
  if (code.endsWith("<") || /[\w$)\]]!$/.test(before)) return false;
  return before === "" || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) || REGEX_AFTER_WORD.test(before);
};

/**
 * Blanks out comments, keeping strings, template literals and regular expressions, so a
 * commented-out test is not counted as a registered one. Newlines are kept.
 */
export function stripComments(source: string): string {
  let out = "";
  let index = 0;
  let depth = 0;
  // The brace depth each open template literal's `${` returns to.
  const templates: Array<number> = [];
  const scanTemplate = () => {
    while (index < source.length) {
      const char = source[index]!;
      if (char === "\\") {
        out += source.slice(index, index + 2);
        index += 2;
      } else if (char === "`") {
        out += char;
        index += 1;
        return;
      } else if (char === "$" && source[index + 1] === "{") {
        out += "${";
        index += 2;
        templates.push(depth);
        depth += 1;
        return;
      } else {
        out += char;
        index += 1;
      }
    }
  };
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/g, " ");
      index = stop;
    } else if (char === "'" || char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== char && source[end] !== "\n")
        end += source[end] === "\\" ? 2 : 1;
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === "`") {
      out += char;
      index += 1;
      scanTemplate();
    } else if (char === "/" && startsRegex(out)) {
      let end = index + 1;
      let inClass = false;
      while (end < source.length && source[end] !== "\n") {
        const c = source[end];
        if (c === "\\") end += 1;
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        end += 1;
      }
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === "}" && templates.at(-1) === depth - 1) {
      templates.pop();
      depth -= 1;
      out += char;
      index += 1;
      scanTemplate();
    } else {
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      out += char;
      index += 1;
    }
  }
  return out;
}

/** Lists the `it`/`test` registrations in a regression file, in source order. */
export function extractTests(source: string): Array<RegressionTest> {
  const tests: Array<RegressionTest> = [];
  for (const match of stripComments(source).matchAll(TEST_CALL)) {
    const [, root = "", chain = "", , rawTitle = ""] = match;
    const title = rawTitle.replace(/\\(.)/g, "$1");
    tests.push({
      title,
      tag: tagOf(title),
      disabled: root.startsWith("x") || DISABLING_MODIFIER.test(chain),
    });
  }
  return tests;
}

/** The tags named in suppression comments for the regression lint rule (`untagged` when none). */
export function ruleSuppressions(source: string): Array<string> {
  const tag = new RegExp(String.raw`(?<![0-9A-Za-z])(${TAG_SOURCE})(?![0-9A-Za-z])`);
  return [...source.matchAll(RULE_SUPPRESSION)].map(([comment]) => {
    const reason = comment.split(/\s--\s/)[1] ?? "";
    return tag.exec(reason)?.[1] ?? "untagged";
  });
}

/** Maps each waived tag to its reason from `Regression-waiver: #563 <reason>` lines. */
export function parseWaivers(body: string): Map<string, string> {
  const waivers = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    const match = WAIVER_LINE.exec(line);
    if (match?.[1] && match[2]) waivers.set(match[1].toLowerCase(), match[2]);
  }
  return waivers;
}

/** A waiver for a commit tag matches when either SHA is a prefix of the other. */
export function isWaived(tag: string, waivers: ReadonlyMap<string, string>): boolean {
  const wanted = tag.toLowerCase();
  for (const waived of waivers.keys()) {
    if (waived === wanted) return true;
    if (!waived.startsWith("#") && !wanted.startsWith("#")) {
      if (waived.startsWith(wanted) || wanted.startsWith(waived)) return true;
    }
  }
  return false;
}
