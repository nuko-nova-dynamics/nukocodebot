// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone CI tooling that runs with Node built-ins only.
import * as NodeChildProcess from "node:child_process";

import { isNukoOwnedBotPath } from "./merge.ts";
import { resolvePrBody } from "./regression-guard.ts";

export type ViolationKind = "marker" | "eval-case" | "table" | "evals" | "comments";

export interface Violation {
  readonly kind: ViolationKind;
  readonly file: string;
  readonly line?: number;
}

export interface ChangedFile {
  readonly status: "A" | "M" | "D";
  readonly path: string;
  readonly patch: string;
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/u;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/u;
const IMPORT_OPEN = /^\s*import\b(?!\s*[(.])/u;
const IMPORT_CLOSE = /\bfrom\s+["'][^"']+["']|^\s*import\s+["']/u;
const UNGUARDED_TABLE = /\bCREATE\s+TABLE\b(?!\s+IF\s+NOT\s+EXISTS)/giu;
const EVAL_CASES = /^evals\/(?:.+\/)?(?:cases\/|cases\.[cm]?[jt]s$)/u;
const MODEL_FACING = [
  /^apps\/server\/src\/nuko\/fixtures\/promptSurface\.golden\.txt$/u,
  /^apps\/server\/src\/provider\/agentContextBudget\.json$/u,
  /^scripts\/nuko\/catch-up-prompt\.md$/u,
  /^apps\/server\/src\/nuko\/(?:approvalRules|botRules)\.ts$/u,
  /^apps\/server\/src\/bots\/botInstructions\.ts$/u,
  /^apps\/server\/src\/provider\/CodexDeveloperInstructions\.ts$/u,
  /^packages\/provider-core\/src\/server\/(?:(?:runtime|orchestration)Instructions|textGenerationPrompts)\.ts$/u,
  /^apps\/server\/src\/mcp\/toolkits\/[^/]+\/tools\.ts$/u,
  /^packages\/contracts\/src\/[^/]*Mcp\.ts$/u,
];
const WAIVER = /^Upstream-guard-waiver:[ \t]*(marker|eval-case|table|evals|comments)[ \t]+\S/gimu;
const COMMENT_BUDGET = "oxlint-plugin-t3code/nuko-comment-budget.json";
const BUDGET_ENTRY = /^([+-])\s*"([^"]+)":\s*(\d+)/u;
const EVALS_LINE = /^Evals:[ \t]*\S/imu;

const MESSAGES: Record<ViolationKind, string> = {
  marker:
    "changes upstream code without a `nuko:` marker in the hunk. Keep upstream edits to an import and one call, and mark them `// nuko:` so the nightly upstream merge can be resolved.",
  "eval-case":
    "changes an upstream eval case file. Nuko cases go in evals/mcp-tool-use/cases/nuko.ndjson or under evals/nuko, so the nightly merge never conflicts.",
  table:
    "creates a table without IF NOT EXISTS. Nuko tables live outside upstream's numbered migrations, so they must be created idempotently.",
  evals:
    "changes model-facing text. Run the evals that cover it (evals/README.md) and name the run in a PR body line `Evals: <command and result>`.",
  comments:
    "raises a file's comment budget. Nuko code adds no comments: make the code say it, or delete the comment.",
};

const raisedBudgets = (patch: string) => {
  const before = new Map<string, number>();
  const after = new Map<string, number>();
  for (const line of patch.split("\n")) {
    const entry = BUDGET_ENTRY.exec(line);
    if (entry) (entry[1] === "-" ? before : after).set(entry[2]!, Number(entry[3]));
  }
  return [...after]
    .filter(([path, count]) => count > (before.get(path) ?? 0))
    .map(([path]) => path);
};

interface Hunk {
  readonly start: number;
  readonly lines: ReadonlyArray<string>;
}

const hunks = (patch: string): Array<Hunk> => {
  const found: Array<{ start: number; lines: Array<string> }> = [];
  for (const line of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(line);
    if (header) found.push({ start: Number(header[1]), lines: [] });
    else if (found.length > 0 && /^[ +-]/u.test(line)) found.at(-1)!.lines.push(line);
  }
  return found;
};

const addedLines = (hunk: Hunk) => {
  const added: Array<{ line: number; text: string }> = [];
  let line = hunk.start;
  for (const text of hunk.lines) {
    if (text.startsWith("+")) added.push({ line, text: text.slice(1) });
    if (!text.startsWith("-")) line += 1;
  }
  return added;
};

const importLines = (hunk: Hunk, side: "+" | "-") => {
  const lines = hunk.lines.flatMap((text, index) =>
    text.startsWith(" ") || text.startsWith(side) ? [{ index, body: text.slice(1) }] : [],
  );
  const boundary = lines.find(({ body }) => IMPORT_OPEN.test(body) || IMPORT_CLOSE.test(body));
  let inside = boundary !== undefined && !IMPORT_OPEN.test(boundary.body);
  const found = new Set<number>();
  for (const { index, body } of lines) {
    const opens = IMPORT_OPEN.test(body);
    if (inside || opens) found.add(index);
    if (opens) inside = !IMPORT_CLOSE.test(body);
    else if (inside && IMPORT_CLOSE.test(body)) inside = false;
  }
  return found;
};

const onlyImportEdits = (hunk: Hunk) => {
  const sides = { "+": importLines(hunk, "+"), "-": importLines(hunk, "-") };
  return hunk.lines.every(
    (text, index) => text.startsWith(" ") || sides[text[0] as "+" | "-"].has(index),
  );
};

const unguardedTables = (hunk: Hunk, side: "+" | "-") =>
  [
    ...hunk.lines
      .filter((text) => text.startsWith(" ") || text.startsWith(side))
      .map((text) => text.slice(1))
      .join("\n")
      .matchAll(UNGUARDED_TABLE),
  ].length;

export function findViolations(
  changed: ReadonlyArray<ChangedFile>,
  upstreamPaths: ReadonlySet<string>,
  prBody: string,
): Array<Violation> {
  const violations: Array<Violation> = [];
  const upstreamOwned = (path: string) => upstreamPaths.has(path) && !isNukoOwnedBotPath(path);
  for (const file of changed) {
    if (MODEL_FACING.some((path) => path.test(file.path)) && !EVALS_LINE.test(prBody)) {
      violations.push({ kind: "evals", file: file.path });
    }
    if (upstreamOwned(file.path) && EVAL_CASES.test(file.path)) {
      violations.push({ kind: "eval-case", file: file.path });
      continue;
    }
    if (file.status === "D") continue;
    if (file.path === COMMENT_BUDGET) {
      if (file.status === "M") {
        for (const path of raisedBudgets(file.patch))
          violations.push({ kind: "comments", file: path });
      }
      continue;
    }
    if (!CODE_FILE.test(file.path) || TEST_FILE.test(file.path)) continue;
    for (const hunk of hunks(file.patch)) {
      const added = addedLines(hunk);
      if (!hunk.lines.some((text) => !text.startsWith(" "))) continue;
      if (file.status === "M" && upstreamOwned(file.path)) {
        const marked = hunk.lines.some((text) => !text.startsWith("-") && text.includes("nuko:"));
        if (!onlyImportEdits(hunk) && !marked) {
          violations.push({ kind: "marker", file: file.path, line: added[0]?.line ?? hunk.start });
        }
      } else if (
        !upstreamOwned(file.path) &&
        unguardedTables(hunk, "+") > unguardedTables(hunk, "-")
      ) {
        violations.push({ kind: "table", file: file.path, line: added[0]?.line ?? hunk.start });
      }
    }
  }
  const waived = new Set([...prBody.matchAll(WAIVER)].map((match) => match[1]!.toLowerCase()));
  return violations.filter((violation) => !waived.has(violation.kind));
}

export const formatViolation = (violation: Violation) =>
  `  ${violation.file}${violation.line === undefined ? "" : `:${violation.line}`} ${MESSAGES[violation.kind]}`;

export const patchesByHeader = (diff: string) =>
  new Map(
    `\n${diff}`
      .split("\ndiff --git ")
      .slice(1)
      .map((section) => `diff --git ${section.replace(/\n?$/u, "\n")}`)
      .reduce<Array<[string, string]>>((patches, section) => {
        const header = section.slice(0, section.indexOf("\n"));
        const last = patches.at(-1);
        if (last?.[0] === header) last[1] += section;
        else patches.push([header, section]);
        return patches;
      }, []),
  );

export const patchOf = (
  patches: ReadonlyMap<string, string>,
  path: string,
  readAlone: () => string,
) => patches.get(`diff --git a/${path} b/${path}`) ?? readAlone();

const git = (args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited with ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout;
};

const allPatches = (mergeBase: string) => {
  try {
    return patchesByHeader(git(["diff", "-U3", "--no-renames", mergeBase, "HEAD"]));
  } catch (error) {
    console.log(`upstream-guard: reading each file on its own, because ${String(error)}`);
    return new Map<string, string>();
  }
};

function main(argv: ReadonlyArray<string>) {
  const option = (name: string) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const base = option("--base");
  const upstream = option("--upstream");
  if (!base || !upstream) {
    throw new Error(
      "Usage: upstream-guard.ts --base <ref> --upstream <ref> [--pr-body-file <file>]",
    );
  }
  const mergeBase = git(["merge-base", "HEAD", base]).trim();
  const upstreamPaths = new Set(
    git(["ls-tree", "-r", "-z", "--name-only", upstream]).split("\0").filter(Boolean),
  );
  const patches = allPatches(mergeBase);
  const changed = git(["diff", "--name-status", "--no-renames", "-z", mergeBase, "HEAD"])
    .split("\0")
    .filter(Boolean)
    .reduce<Array<ChangedFile>>((files, entry, index, entries) => {
      if (index % 2 === 1) {
        const status = entries[index - 1]!.charAt(0) as ChangedFile["status"];
        const patch =
          status === "D"
            ? ""
            : patchOf(patches, entry, () =>
                git(["diff", "-U3", "--no-renames", mergeBase, "HEAD", "--", entry]),
              );
        files.push({ status, path: entry, patch });
      }
      return files;
    }, []);
  const body = resolvePrBody({
    bodyFile: option("--pr-body-file"),
    env: process.env,
    ghPrView: () => undefined,
  }).body;
  const violations = findViolations(changed, upstreamPaths, body);
  console.log(
    `upstream-guard: ${changed.length} changed files since ${mergeBase.slice(0, 12)}, ${violations.length} problems.`,
  );
  for (const violation of violations) console.log(formatViolation(violation));
  if (violations.length > 0) {
    console.log(
      "To accept one kind on purpose, add a PR body line: Upstream-guard-waiver: <marker|eval-case|table|evals|comments> <reason>",
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
