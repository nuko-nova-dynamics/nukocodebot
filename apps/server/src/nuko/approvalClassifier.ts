import type { OrchestrationV2RuntimeRequest, OrchestrationV2TurnItem } from "@t3tools/contracts";

import { credentialFloorMatch } from "./credentialFloor.ts";

export type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;
export type ApprovalAction = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "command_execution" | "file_change" }
>;

/**
 * Who may answer an approval. `bot`: the Bot may accept or decline it. `julio`: only Julio accepts
 * it; the Bot may decline. `person`: it asks for a person, so the Bot may not answer it at all.
 */
export type BotApprovalVerdict =
  | { readonly kind: "bot" }
  | { readonly kind: "julio"; readonly reason: string }
  | { readonly kind: "person"; readonly reason: string };

export interface BotApprovalFacts {
  readonly request: Pick<OrchestrationV2RuntimeRequest, "kind">;
  readonly item: ApprovalItem | undefined;
  /** The tool call the approval is for, matched on the provider's own item id. */
  readonly action: ApprovalAction | undefined;
  /** The worker's worktree or project folder. */
  readonly workspace: string | undefined;
  readonly home: string;
  readonly secretsPaths: ReadonlyArray<string>;
}

const julio = (reason: string): BotApprovalVerdict => ({ kind: "julio", reason });

// Paths a command may name outside its workspace without reading or writing anything there.
const HARMLESS_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin"]);

/** `path` with `.` and `..` resolved against `from`, or undefined when it cannot be placed. */
function resolvePath(path: string, from: string, home: string): string | undefined {
  let absolute = path;
  const homePrefix = /^(?:~|\$\{?HOME\}?)(?=\/|$)/u.exec(path);
  if (homePrefix !== null) absolute = home + path.slice(homePrefix[0].length);
  else if (path.startsWith("~")) return undefined;
  else if (!path.startsWith("/")) absolute = `${from}/${path}`;
  const parts: Array<string> = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

// A drive letter, a backslash path or a Windows variable: the server's path checks are POSIX only.
const WINDOWS_PATH =
  /(?:^|[\s"'=(])[A-Za-z]:[\\/]|\\\\|%(?:USERPROFILE|HOMEPATH|HOMEDRIVE|APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMROOT|TEMP|TMP)%|\$env:|(?:^|[\s"'=])\.{0,2}\\/iu;

const inside = (path: string | undefined, workspace: string) =>
  path !== undefined && (path === workspace || path.startsWith(`${workspace}/`));

/**
 * The words of a command as a POSIX shell splits them: quotes and backslashes join, blanks and
 * operators separate, and `--opt=value` counts as its value. Undefined when a quote is left open
 * or the command substitutes another command, which the server cannot read.
 */
export function commandWords(command: string): ReadonlyArray<string> | undefined {
  if (/`|\$\(/u.test(command)) return undefined;
  const words: Array<string> = [];
  let word = "";
  let started = false;
  const finish = () => {
    if (started) {
      const value = /^-[^=]*=/u.test(word) ? word.slice(word.indexOf("=") + 1) : word;
      if (value !== "") words.push(value);
    }
    word = "";
    started = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "'") {
      const close = command.indexOf("'", index + 1);
      if (close === -1) return undefined;
      word += command.slice(index + 1, close);
      started = true;
      index = close;
    } else if (char === '"') {
      let closed = false;
      for (index += 1; index < command.length; index += 1) {
        const inner = command[index]!;
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === "\\" && index + 1 < command.length) {
          index += 1;
          word += command[index];
        } else word += inner;
      }
      if (!closed) return undefined;
      started = true;
    } else if (char === "\\") {
      if (index + 1 < command.length) word += command[index + 1];
      index += 1;
      started = true;
    } else if (/[\s;&|()<>]/u.test(char)) finish();
    else {
      word += char;
      started = true;
    }
  }
  finish();
  return words;
}

const looksLikePath = (word: string) =>
  word.startsWith("/") ||
  word.startsWith("~") ||
  /^\$\{?HOME\}?/u.test(word) ||
  word === ".." ||
  word.startsWith("../") ||
  word.includes("/../");

/** Codex writes these lines into the action from its structured request; other providers do not. */
const actionLines = (item: ApprovalItem) => (item.prompt ?? "").split("\n");

/**
 * A Bot may accept only what the server can read as one command, or one file change, inside the
 * worker's workspace that no credential pattern matches. Everything else is Julio's.
 */
export function classifyBotApproval(facts: BotApprovalFacts): BotApprovalVerdict {
  const { request, item, action } = facts;
  if (request.kind === "mcp-elicitation" || item?.pushHooks !== undefined || item?.appName) {
    return {
      kind: "person",
      reason: "It asks for a person (an app, or Nuko itself), so only Julio answers it.",
    };
  }
  if (item === undefined) return julio("Its details have not arrived.");
  const workspace = facts.workspace?.replace(/\/+$/u, "");
  if (workspace === undefined || workspace === "") return julio("The worker has no workspace.");
  if (request.kind === "permission") {
    return julio("It grants file or network access beyond one action.");
  }
  const lines = actionLines(item);
  if (lines.some((line) => line.startsWith("network "))) {
    return julio("It grants network access.");
  }
  if (lines.some((line) => line.startsWith("write "))) {
    return julio("It grants write access to a whole folder.");
  }
  const floor = (texts: ReadonlyArray<string | undefined>) =>
    credentialFloorMatch([...texts, item.reason], facts.secretsPaths);

  if (request.kind === "command") {
    if (action?.type !== "command_execution" || action.input.trim() === "") {
      return julio("Its command has not arrived.");
    }
    if (WINDOWS_PATH.test(action.input))
      return julio("It uses Windows paths, which a Bot cannot check.");
    const cwdLine = lines
      .find((line) => line.startsWith("cwd "))
      ?.slice(4)
      .trim();
    const cwd = cwdLine === undefined ? workspace : resolvePath(cwdLine, workspace, facts.home);
    if (!inside(cwd, workspace)) return julio("It runs outside the worker's workspace.");
    const words = commandWords(action.input);
    if (words === undefined) return julio("Its command cannot be read reliably.");
    const outside = words.find(
      (word) =>
        // A path through another variable cannot be placed, so it counts as outside.
        (/^\$(?!\{?HOME\}?(?:\/|$))/u.test(word) && word.includes("/")) ||
        (looksLikePath(word) &&
          !HARMLESS_PATHS.has(word) &&
          !inside(resolvePath(word, cwd!, facts.home), workspace)),
    );
    if (outside !== undefined) return julio(`It names a path outside the workspace: ${outside}`);
    const matched = floor([action.input]);
    if (matched !== undefined) return julio(`It ${matched.reason}.`);
    return { kind: "bot" };
  }

  if (request.kind === "file-change") {
    if (action?.type !== "file_change") return julio("Its file change has not arrived.");
    // `fileName` can be a display title when the provider gave no path, so only `changes` counts.
    const paths = (action.changes ?? []).flatMap((change) =>
      change.oldPath === undefined ? [change.path] : [change.path, change.oldPath],
    );
    if (paths.length === 0) return julio("Its file path is not known.");
    if (paths.some((path) => WINDOWS_PATH.test(path) || path.includes("\\"))) {
      return julio("It uses Windows paths, which a Bot cannot check.");
    }
    const outside = paths.find(
      (path) => !inside(resolvePath(path, workspace, facts.home), workspace),
    );
    if (outside !== undefined) return julio(`It changes a file outside the workspace: ${outside}`);
    const matched = floor(paths);
    if (matched !== undefined) return julio(`It ${matched.reason}.`);
    return { kind: "bot" };
  }

  return julio("A Bot accepts only one command or one file change in the workspace.");
}
