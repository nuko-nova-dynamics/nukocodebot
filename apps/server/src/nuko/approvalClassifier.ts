import { nukoApprovalIsForPerson } from "@t3tools/contracts/nuko/notifications";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import {
  commandParts,
  parseCurlShortHeaderOption,
  readCommandPart,
  SAFE_HTTP_METADATA_HEADER,
  stripUnquotedShellComments,
} from "./approvalCommand.ts";
import { credentialFloorMatch, namesCredentialFile } from "./credentialFloor.ts";
import { renderOwnerText } from "./owner.ts";

export { commandWords } from "./approvalCommand.ts";

export type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;
export type ApprovalAction = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "command_execution" | "file_change" }
>;

/**
 * Who may answer an approval. `bot`: the Bot may accept or decline it. `owner`: only the owner accepts
 * it; the Bot may decline. `person`: it asks for a person, so the Bot may not answer it at all.
 */
export type BotApprovalVerdict =
  | { readonly kind: "bot"; readonly needsAuthority?: true }
  | { readonly kind: "owner"; readonly reason: string; readonly advice?: string }
  | { readonly kind: "person"; readonly reason: string };

export interface BotApprovalFacts {
  readonly request: Pick<OrchestrationV2RuntimeRequest, "kind">;
  readonly item: ApprovalItem | undefined;
  /** The tool call the approval is for, matched on the provider's own item id. */
  readonly action: ApprovalAction | undefined;
  /** The worker's worktree or project folder. */
  readonly workspace: string | undefined;
  readonly home: string;
  readonly actsForMe?: boolean;
  readonly projectRoots?: ReadonlyArray<string>;
  readonly privateRoots?: ReadonlyArray<string>;
  readonly statePaths?: ReadonlyArray<string>;
  readonly appHome?: string;
  readonly inspectPath?: (path: string) => void;
  readonly secretsPaths: ReadonlyArray<string>;
}

const ownerOnly = (reason: string) => ({ kind: "owner" as const, reason });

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

const PROTECTED_PATH =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.password-store|\.1password|\.bitwarden|\.op|keychains?|keyrings?|1password|bitwarden|keepassxc?|launchagents|launchdaemons|systemd|cron(?:[.-]\w+)?|crontab|profiles\.ini|logins\.json|places\.sqlite|key4\.db|login data(?:-journal)?|cookies(?:\.sqlite|-journal)?|local storage|session storage|web data(?:-journal)?|statev2?\.sqlite(?:-wal|-shm)?|\.bash_history|\.zsh_history|\.sh_history|\.zhistory|fish_history|\.python_history|\.node_repl_history|\.bashrc|\.bash_profile|\.bash_login|\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.zlogout|\.profile|config\.fish)(?=\/|$)|(?:^|\/)(?:bravesoftware|google\/chrome[^/]*|chrome[^/]*|chromium[^/]*|firefox|(?:com\.apple\.)?safari|ardia|vivaldi|microsoft edge|opera)(?=\/|$)|(?:^|\/)\.mozilla(?=\/|$)/iu;

const protectedPath = (path: string, facts: BotApprovalFacts) => {
  const appHomes = [`${facts.home}/.nuko`, `${facts.home}/.t3`, facts.appHome].filter(
    (root) => root !== undefined,
  );
  return (
    path === "/" ||
    path === facts.home ||
    /^(?:\/etc\/(?:profile(?:\.d)?|bash\.bashrc|zsh)(?:\/|$)|\/var\/spool\/cron(?:\/|$))/u.test(
      path,
    ) ||
    (facts.statePaths ?? []).some((root) => inside(path, root)) ||
    PROTECTED_PATH.test(path) ||
    /(?:^|\/)\.git\/config(?:\/|$)/iu.test(path) ||
    (appHomes.some((root) => inside(path, root)) &&
      !(facts.privateRoots ?? []).some((root) => inside(path, root)))
  );
};

// An unfamiliar program in a compound command can change cwd or run another program.
const KNOWN_COMMANDS = new Set([
  "cat",
  "cmp",
  "cp",
  "cut",
  "diff",
  "echo",
  "head",
  "ls",
  "mkdir",
  "mv",
  "printf",
  "pwd",
  "rm",
  "rmdir",
  "stat",
  "tail",
  "touch",
  "uniq",
  "wc",
]);

const OPAQUE_COMMANDS = new Set([
  "!",
  "awk",
  "builtin",
  "busybox",
  "command",
  "env",
  "eval",
  "exec",
  "gawk",
  "mawk",
  "nice",
  "nohup",
  "osascript",
  "parallel",
  "sed",
  "setsid",
  "ssh",
  "sudo",
  "time",
  "timeout",
  "watch",
  "xargs",
]);
const SEND_COMMANDS = new Set(["nc", "ncat", "netcat", "scp", "sftp", "socat"]);
const NETWORK_URL = /^[a-z][a-z0-9+.-]*:\/\//iu;
const REMOTE_TARGET = /^[^/:]+:/u;

function runsInlineCode(program: string, words: ReadonlyArray<string>) {
  if (OPAQUE_COMMANDS.has(program)) return true;
  if (/^(?:bash|dash|fish|sh|zsh)$/u.test(program)) {
    return words.some((word) => /^-[^-]*c|^--command(?:=|$)/u.test(word));
  }
  if (/^(?:python[\w.-]*|node|ruby|perl|php|deno|bun)$/u.test(program)) {
    return (
      words.some((word) => /^-[^-]*[cep]|^--(?:eval|print)(?:=|$)/u.test(word)) ||
      ((program === "deno" || program === "bun") && words.includes("eval"))
    );
  }
  return (
    program === "find" && words.some((word) => /^-(?:exec(?:dir)?|ok(?:dir)?|delete)$/u.test(word))
  );
}

const WGET_SHORT_VALUE_FLAGS = new Set([
  "A",
  "B",
  "D",
  "I",
  "O",
  "P",
  "Q",
  "R",
  "T",
  "U",
  "X",
  "a",
  "e",
  "i",
  "l",
  "o",
  "t",
  "w",
]);

const OPAQUE_WGETRC_KEYS = new Set([
  "bodydata",
  "bodyfile",
  "config",
  "header",
  "input",
  "inputfile",
  "inputmetalink",
  "method",
  "postdata",
  "postfile",
  "useaskpass",
]);

function isOpaqueWgetExecuteValue(value: string): boolean {
  const match = /^\s*([a-zA-Z0-9_.-]+)\s*=/u.exec(value);
  if (match === null) return false;
  return OPAQUE_WGETRC_KEYS.has(match[1]!.replace(/[_-]/gu, "").toLowerCase());
}

function hasWgetOpaqueDestinationOption(words: ReadonlyArray<string>): boolean {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") break;
    if (!word.startsWith("-")) continue;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const opt = eq === -1 ? word : word.slice(0, eq);
      if (
        (opt.startsWith("--inp") &&
          ("--input-file".startsWith(opt) || "--input-metalink".startsWith(opt))) ||
        (opt.startsWith("--conf") && "--config".startsWith(opt)) ||
        (opt.startsWith("--use-a") && "--use-askpass".startsWith(opt)) ||
        (opt.startsWith("--post-d") && "--post-data".startsWith(opt)) ||
        (opt.startsWith("--post-f") && "--post-file".startsWith(opt)) ||
        (opt.startsWith("--body-d") && "--body-data".startsWith(opt)) ||
        (opt.startsWith("--body-f") && "--body-file".startsWith(opt))
      ) {
        return true;
      }
      if (opt.startsWith("--met") && "--method".startsWith(opt)) {
        const value = eq === -1 ? (words[index + 1] ?? "") : word.slice(eq + 1);
        if (/^(?:POST|PUT|PATCH)$/iu.test(value)) return true;
        if (eq === -1) index += 1;
        continue;
      }
      if (opt.startsWith("--exe") && "--execute".startsWith(opt)) {
        const value = eq === -1 ? (words[index + 1] ?? "") : word.slice(eq + 1);
        if (isOpaqueWgetExecuteValue(value)) {
          return true;
        }
        if (eq === -1) index += 1;
      }
      continue;
    }
    for (let j = 1; j < word.length; j += 1) {
      const ch = word[j]!;
      const rest = word.slice(j + 1);
      if (ch === "i") return true;
      if (ch === "e") {
        const value = rest === "" ? (words[index + 1] ?? "") : rest;
        if (isOpaqueWgetExecuteValue(value)) {
          return true;
        }
        if (rest === "") index += 1;
        break;
      }
      if (WGET_SHORT_VALUE_FLAGS.has(ch)) {
        if (rest === "") index += 1;
        break;
      }
    }
  }
  return false;
}

function hasCurlOpaqueOrSendLongOption(words: ReadonlyArray<string>): boolean {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") break;
    if (!word.startsWith("--")) continue;
    const eq = word.indexOf("=");
    const opt = eq === -1 ? word : word.slice(0, eq);
    if (
      (opt.startsWith("--conf") && "--config".startsWith(opt)) ||
      (opt.startsWith("--up") && "--upload-file".startsWith(opt)) ||
      (opt.startsWith("--da") && ("--data".startsWith(opt) || opt.startsWith("--data-"))) ||
      (opt.startsWith("--fo") && ("--form".startsWith(opt) || opt.startsWith("--form-"))) ||
      (opt.startsWith("--js") && "--json".startsWith(opt)) ||
      (opt.startsWith("--var") && "--variable".startsWith(opt)) ||
      opt.startsWith("--expa")
    ) {
      return true;
    }
    if (opt.startsWith("--req") && "--request".startsWith(opt)) {
      const value = eq === -1 ? (words[index + 1] ?? "") : word.slice(eq + 1);
      if (/^(?:POST|PUT|PATCH)$/iu.test(value)) return true;
      if (eq === -1) index += 1;
    }
  }
  return false;
}

function sendsData(program: string, words: ReadonlyArray<string>) {
  if (SEND_COMMANDS.has(program)) return true;
  if (program === "curl" || program === "wget") {
    return (
      (program === "wget" && hasWgetOpaqueDestinationOption(words)) ||
      (program === "curl" && hasCurlOpaqueOrSendLongOption(words)) ||
      words.some(
        (word, index) =>
          /^-[A-Za-z]*[TdFK]|^--(?:upload-file|data(?:-[a-z-]+)?|form(?:-string)?|post-(?:file|data)|body-(?:file|data)|config)(?:=|$)/u.test(
            word,
          ) ||
          /^(?:-[A-Za-z]*X|--(?:request|method)=)(?:POST|PUT|PATCH)$/iu.test(word) ||
          (/^(?:-[A-Za-z]*X|--request|--method)$/u.test(word) &&
            /^(?:POST|PUT|PATCH)$/iu.test(words[index + 1] ?? "")),
      )
    );
  }
  return (
    (program === "rsync" || (program === "git" && words.includes("push"))) &&
    words.some((word) => REMOTE_TARGET.test(word))
  );
}

const SHARED_BRANCH =
  /\*|^(?:(?:refs\/)?heads\/)?(?:main|master|trunk|develop|development|staging|production|release(?:[/-].+)?)?$/u;

const FORCE_PUSH_ADVICE =
  'Decline it and tell the worker: "Use a revert or a new branch; if only a force-push works, say why."';

function rewritesSharedBranch(program: string, words: ReadonlyArray<string>) {
  const push = program === "git" ? words.indexOf("push") : -1;
  if (push === -1) return false;
  let forced = false;
  let everyBranch = false;
  let options = true;
  const operands: Array<string> = [];
  for (let index = push + 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (!options || !/^-./u.test(word)) operands.push(word);
    else if (word === "--") options = false;
    else if (word.startsWith("--")) {
      if (/^--m[a-z]*$/u.test(word)) return true;
      const lease = /^--force-w[a-z-]*=([^:]+)/u.exec(word)?.[1];
      if (lease !== undefined && SHARED_BRANCH.test(lease)) return true;
      if (/^--force(?:-w[a-z-]*)?(?:=|$)/u.test(word)) forced = true;
      if (/^--(?:all?|b[a-z]*)$/u.test(word)) everyBranch = true;
      if (/^--(?:push-option|repo|receive-pack|exec)$/u.test(word)) index += 1;
    } else {
      const flags = word.slice(1).split("o", 1)[0]!;
      if (flags.includes("f")) forced = true;
      if (word.length === flags.length + 2) index += 1;
    }
  }
  if (forced && everyBranch) return true;
  return operands
    .slice(1)
    .some(
      (refspec) =>
        (forced || refspec.startsWith("+")) &&
        SHARED_BRANCH.test(refspec.replace(/^\+/u, "").split(":").at(-1)!),
    );
}

// Short options can attach an absolute path. A relative path with a slash can be ambiguous
// with a cluster of short flags, so require a known form before treating it as a path.
function optionPath(program: string, word: string) {
  const equals = /^--?[\w-]+=(.+)$/u.exec(word);
  if (equals !== null) return equals[1];
  const short = /^-[A-Za-z]((?:\/|\.\.?\/|~\/).+)$/u.exec(word);
  if (short !== null) return short[1];
  if ((program === "cp" || program === "mv") && /^-t[^/][^=]*\//u.test(word)) {
    return word.slice(2);
  }
  return undefined;
}

/**
 * Check the action and credential floor before applying the workspace restriction.
 * Standing authority can widen the workspace for one action.
 */
export function classifyBotApproval(facts: BotApprovalFacts): BotApprovalVerdict {
  const { request, item, action } = facts;
  if (nukoApprovalIsForPerson(request.kind, item)) {
    return {
      kind: "person",
      reason: renderOwnerText(
        "It asks for a person (an app, or Nuko itself), so only {{owner}} answers it.",
      ),
    };
  }
  if (item === undefined) return ownerOnly("Its details have not arrived.");
  const workspace = facts.workspace?.replace(/\/+$/u, "");
  if (workspace === undefined || workspace === "") return ownerOnly("The worker has no workspace.");
  if (
    !workspace.startsWith("/") ||
    inside(facts.home, workspace) ||
    protectedPath(workspace, facts)
  ) {
    return ownerOnly("The worker's workspace cannot be used as an approval scope.");
  }
  if (request.kind === "permission") {
    return ownerOnly("It grants file or network access beyond one action.");
  }
  // Codex prefixes its structured cwd and grant details with the command verbatim.
  const prompt =
    action?.type === "command_execution" &&
    (item.prompt === action.input || item.prompt?.startsWith(action.input + "\n"))
      ? item.prompt.slice(action.input.length + 1)
      : item.prompt;
  const lines = (prompt ?? "").split("\n");
  if (lines.some((line) => line.startsWith("network "))) {
    return ownerOnly("It grants network access.");
  }
  if (lines.some((line) => line.startsWith("write "))) {
    return ownerOnly("It grants write access to a whole folder.");
  }
  const floor = (texts: ReadonlyArray<string | undefined>) =>
    credentialFloorMatch([...texts, item.reason], facts.secretsPaths);

  const managedRoots = (
    facts.actsForMe ? [...(facts.projectRoots ?? []), ...(facts.privateRoots ?? [])] : []
  )
    .map((root) => root.replace(/\/+$/u, ""))
    .filter(
      (root) => root.startsWith("/") && !inside(facts.home, root) && !protectedPath(root, facts),
    );
  const allowed = [workspace, ...managedRoots];
  const checkPaths = (paths: ReadonlyArray<string>, cwd: string) => {
    let needsAuthority = false;
    for (const path of paths) {
      if (path.split("/").includes(".."))
        return ownerOnly("The server cannot verify a path that traverses a parent directory.");
      const resolved = resolvePath(path, cwd, facts.home);
      if (resolved === undefined) return ownerOnly("It names a path the server cannot place.");
      const inWorkspace = inside(resolved, workspace);
      if (
        PROTECTED_PATH.test(path) ||
        protectedPath(resolved, facts) ||
        (!inWorkspace && namesCredentialFile(resolved)) ||
        (!inWorkspace && /(?:^|\/)\.git(?:\/|$)/iu.test(resolved)) ||
        floor([resolved]) !== undefined
      )
        return ownerOnly("It names a protected path.");
      if (!allowed.some((root) => inside(resolved, root)))
        return ownerOnly(`It names a path outside the Bot's approval scope: ${path}`);
      facts.inspectPath?.(resolved);
      if (!inWorkspace) needsAuthority = true;
    }
    return needsAuthority
      ? ({ kind: "bot", needsAuthority: true } as const)
      : ({ kind: "bot" } as const);
  };

  if (request.kind === "command") {
    if (action?.type !== "command_execution" || action.input.trim() === "") {
      return ownerOnly("Its command has not arrived.");
    }
    const cwdLine = lines
      .find((line) => line.startsWith("cwd "))
      ?.slice(4)
      .trim();
    if (cwdLine?.split("/").includes(".."))
      return ownerOnly(
        "The server cannot verify a working directory that traverses a parent directory.",
      );
    const cwd = cwdLine === undefined ? workspace : resolvePath(cwdLine, workspace, facts.home);
    if (cwd === undefined) return ownerOnly("Its working directory cannot be placed.");
    const strippedInput = stripUnquotedShellComments(action.input);
    if (strippedInput === undefined) return ownerOnly("Its command cannot be read reliably.");
    const shellParts = commandParts(strippedInput);
    if (shellParts === undefined || shellParts.length === 0)
      return ownerOnly("Its command cannot be read reliably.");
    const parts = [];
    for (const shellPart of shellParts) {
      const part = readCommandPart(strippedInput, shellPart);
      if (part === undefined) return ownerOnly("Its command cannot be read reliably.");
      parts.push(part);
    }

    let cursor = 0;
    const commandChunks = [];
    for (const { start, end } of parts.flatMap((part) => part.text)) {
      commandChunks.push(strippedInput.slice(cursor, start), " ".repeat(end - start));
      cursor = end;
    }
    commandChunks.push(strippedInput.slice(cursor));
    const commandText = commandChunks.join("");
    const matched =
      floor([commandText, prompt]) ??
      parts
        .flatMap(({ invocation }) =>
          invocation === undefined ? [] : [commandText.slice(invocation.start, invocation.end)],
        )
        .map((command) => credentialFloorMatch([command], facts.secretsPaths))
        .find(Boolean);
    if (matched !== undefined) return ownerOnly(`It ${matched.reason}.`);
    if (WINDOWS_PATH.test(commandText))
      return ownerOnly("It uses Windows paths, which a Bot cannot check.");

    const paths = [cwd];
    for (const { name, words, redirects, values } of parts) {
      paths.push(...values, ...redirects.filter((path) => !HARMLESS_PATHS.has(path)));
      const program = name.split("/").at(-1)!;
      if (/^(?:crontab|systemctl|launchctl)$/u.test(program))
        return ownerOnly("It manages system startup or scheduled jobs.");
      if (
        runsInlineCode(program, words) ||
        (program === "git" &&
          words[0]?.startsWith("-") &&
          words.some((word) => /^-c|^--(?:config-env|exec-path)(?:=|$)/u.test(word)))
      )
        return ownerOnly("It can run code the server cannot check.");
      if (rewritesSharedBranch(program, words))
        return {
          ...ownerOnly("It rewrites the history of a shared branch."),
          advice: FORCE_PUSH_ADVICE,
        };
      // In a plain `git push <remote> <branch>`, branch names are refs, not file operands.
      const plainGitPush =
        program === "git" &&
        words[0] === "push" &&
        /^\w[\w.-]*$/u.test(words[1] ?? "") &&
        words.slice(2).every((word) => /^\+?\w[\w./-]*(?::\w[\w./-]*)?$/u.test(word));
      const args = plainGitPush ? words.slice(0, 2) : words;
      if (sendsData(program, args)) return ownerOnly("It can send data off the machine.");
      if (name.includes("/") || name.startsWith(".") || name.startsWith("~")) paths.push(name);
      const destructive = /^(?:rm|rmdir|mv)$/u.test(program);
      const urlOperand = /^(?:curl|wget|git|rsync)$/u.test(program);
      const operands = [];
      const flags = [];
      let options = true;
      for (let i = 0; i < args.length; i += 1) {
        const word = args[i]!;
        if (options && word === "--") {
          options = false;
          continue;
        }
        let path = word;
        if (options && word.startsWith("-")) {
          flags.push(word);
          if (program === "curl" || program === "wget") {
            const shortHeader =
              program === "curl"
                ? parseCurlShortHeaderOption(word)
                : ({ kind: "none", consumesNext: false } as const);
            const isSeparateHeaderFlag = word === "--header" || shortHeader.kind === "next";
            if (isSeparateHeaderFlag && SAFE_HTTP_METADATA_HEADER.test(args[i + 1] ?? "")) {
              i += 1;
              continue;
            }
            const attachedHeader = word.startsWith("--header=")
              ? word.slice("--header=".length)
              : shortHeader.kind === "attached"
                ? shortHeader.value
                : undefined;
            if (attachedHeader !== undefined && SAFE_HTTP_METADATA_HEADER.test(attachedHeader)) {
              continue;
            }
          }
          if (!/[/=]/u.test(word)) continue;
          if (program === "curl" && /^-[A-Za-z]*[eA][a-z][a-z0-9+.-]*:\/\/.+$/iu.test(word)) {
            continue;
          }
          const value = optionPath(program, word);
          if (value === undefined)
            return ownerOnly("It has an option whose path the server cannot place.");
          path = value;
        }
        if (
          (!HARMLESS_PATHS.has(path) || destructive) &&
          (!urlOperand || !NETWORK_URL.test(path))
        ) {
          operands.push(path);
        }
      }
      if (
        program === "rmdir" &&
        flags.some(
          (flag) =>
            /^-[A-Za-z]*p[A-Za-z]*$/u.test(flag) ||
            (flag.startsWith("--p") && "--parents".startsWith(flag)),
        )
      ) {
        return ownerOnly("It can remove parent directories beyond the named path.");
      }
      if (facts.actsForMe && destructive) {
        const recursive =
          program === "rm" &&
          flags.some(
            (flag) =>
              /^-[A-Za-z]*[rR][A-Za-z]*$/u.test(flag) ||
              (flag.startsWith("--r") && "--recursive".startsWith(flag)),
          );
        for (const operand of operands) {
          const target = resolvePath(operand, cwd, facts.home);
          if (
            target !== undefined &&
            (managedRoots.includes(target) || /(?:^|\/)\.git$/iu.test(target))
          )
            return ownerOnly("It removes or moves a project root, worker folder or Git directory.");
          if (recursive && !inside(target, workspace))
            return ownerOnly("It recursively removes a path outside the workspace.");
        }
      }
      paths.push(...operands);
    }
    const verdict = checkPaths(paths, cwd);
    if (verdict.kind !== "bot") return verdict;
    if (parts.length > 1 || verdict.needsAuthority) {
      if (
        parts.some(
          ({ name, words }) =>
            !KNOWN_COMMANDS.has(name) ||
            ((name === "cp" || name === "ls") &&
              words.some((word) => /^-(?:-[a-z-]*dereference|[^-]*[HL])$/u.test(word))),
        ) ||
        /[[\]*?{}]/u.test(commandText)
      )
        return ownerOnly("The server cannot check every part or path in this command.");
    }
    return verdict;
  }

  if (request.kind === "file-change") {
    if (action?.type !== "file_change") return ownerOnly("Its file change has not arrived.");
    // `fileName` can be a display title when the provider gave no path, so only `changes` counts.
    const paths = (action.changes ?? []).flatMap((change) =>
      change.oldPath === undefined ? [change.path] : [change.path, change.oldPath],
    );
    if (paths.length === 0) return ownerOnly("Its file path is not known.");
    if (paths.some((path) => WINDOWS_PATH.test(path) || path.includes("\\"))) {
      return ownerOnly("It uses Windows paths, which a Bot cannot check.");
    }
    const matched = floor(paths);
    if (matched !== undefined) return ownerOnly(`It ${matched.reason}.`);
    return checkPaths([workspace, ...paths], workspace);
  }

  return ownerOnly("A Bot accepts only one command or one file change in the workspace.");
}
