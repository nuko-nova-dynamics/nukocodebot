import {
  nukoApprovalIsForPerson,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import { credentialFloorMatch, namesCredentialFile } from "./credentialFloor.ts";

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
  | { readonly kind: "bot"; readonly needsAuthority?: true }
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
  readonly actsForMe?: boolean;
  readonly projectRoots?: ReadonlyArray<string>;
  readonly privateRoots?: ReadonlyArray<string>;
  readonly statePaths?: ReadonlyArray<string>;
  readonly appHome?: string;
  readonly inspectPath?: (path: string) => void;
  readonly secretsPaths: ReadonlyArray<string>;
}

const julio = (reason: string) => ({ kind: "julio" as const, reason });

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

/** Split the shell syntax the classifier understands, or return undefined for ambiguous input. */
function commandParts(command: string): ReadonlyArray<ReadonlyArray<string>> | undefined {
  if (/`|\$\(/u.test(command)) return undefined;
  const commands: Array<string[]> = [[]];
  let word = "";
  let started = false;
  const finish = () => {
    if (started) commands.at(-1)!.push(word);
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
    } else if (char === "&" && /[<>]/u.test(command[index - 1] ?? "")) {
      // Descriptor duplication such as 2>&1 is a redirection within this part.
      finish();
    } else if (/[;&|()\n]/u.test(char)) {
      finish();
      if (commands.at(-1)!.length > 0) commands.push([]);
    } else if (/[\s<>]/u.test(char)) {
      if (
        /[<>]/u.test(char) &&
        commands.at(-1)!.length === 0 &&
        (!started || /^\d+$/u.test(word))
      ) {
        return undefined;
      }
      finish();
    } else {
      word += char;
      started = true;
    }
  }
  finish();
  return commands.filter((part) => part.length > 0);
}

export const commandWords = (command: string) => commandParts(command)?.flat();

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
const OPAQUE_WORD = /[\s|;&<>$`]/u;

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

function sendsData(program: string, words: ReadonlyArray<string>) {
  if (SEND_COMMANDS.has(program)) return true;
  if (program === "curl" || program === "wget") {
    return words.some(
      (word, index) =>
        /^-[A-Za-z]*[TdFK]|^--(?:upload-file|data(?:-[a-z-]+)?|form(?:-string)?|post-(?:file|data)|body-(?:file|data)|config)(?:=|$)/u.test(
          word,
        ) ||
        /^(?:-[A-Za-z]*X|--(?:request|method)=)(?:POST|PUT|PATCH)$/iu.test(word) ||
        (/^(?:-[A-Za-z]*X|--request|--method)$/u.test(word) &&
          /^(?:POST|PUT|PATCH)$/iu.test(words[index + 1] ?? "")),
    );
  }
  return (
    (program === "rsync" || (program === "git" && words.includes("push"))) &&
    words.some((word) => REMOTE_TARGET.test(word))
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

/** Codex writes these lines into the action from its structured request; other providers do not. */
const actionLines = (item: ApprovalItem) => (item.prompt ?? "").split("\n");

/**
 * Check the action and credential floor before applying the workspace restriction.
 * Standing authority can widen the workspace for one action.
 */
export function classifyBotApproval(facts: BotApprovalFacts): BotApprovalVerdict {
  const { request, item, action } = facts;
  if (nukoApprovalIsForPerson(request.kind, item)) {
    return {
      kind: "person",
      reason: "It asks for a person (an app, or Nuko itself), so only Julio answers it.",
    };
  }
  if (item === undefined) return julio("Its details have not arrived.");
  const workspace = facts.workspace?.replace(/\/+$/u, "");
  if (workspace === undefined || workspace === "") return julio("The worker has no workspace.");
  if (
    !workspace.startsWith("/") ||
    inside(facts.home, workspace) ||
    protectedPath(workspace, facts)
  ) {
    return julio("The worker's workspace cannot be used as an approval scope.");
  }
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
        return julio("The server cannot verify a path that traverses a parent directory.");
      const resolved = resolvePath(path, cwd, facts.home);
      if (resolved === undefined) return julio("It names a path the server cannot place.");
      const inWorkspace = inside(resolved, workspace);
      if (
        PROTECTED_PATH.test(path) ||
        protectedPath(resolved, facts) ||
        namesCredentialFile(resolved) ||
        (!inWorkspace && /(?:^|\/)\.git(?:\/|$)/iu.test(resolved)) ||
        floor([resolved]) !== undefined
      )
        return julio("It names a protected path.");
      if (!allowed.some((root) => inside(resolved, root)))
        return julio(`It names a path outside the Bot's approval scope: ${path}`);
      facts.inspectPath?.(resolved);
      if (!inWorkspace) needsAuthority = true;
    }
    return needsAuthority
      ? ({ kind: "bot", needsAuthority: true } as const)
      : ({ kind: "bot" } as const);
  };

  if (request.kind === "command") {
    if (action?.type !== "command_execution" || action.input.trim() === "") {
      return julio("Its command has not arrived.");
    }
    const matched = floor([action.input, item.prompt]);
    if (matched !== undefined) return julio(`It ${matched.reason}.`);
    if (WINDOWS_PATH.test(action.input))
      return julio("It uses Windows paths, which a Bot cannot check.");
    const cwdLine = lines
      .find((line) => line.startsWith("cwd "))
      ?.slice(4)
      .trim();
    if (cwdLine?.split("/").includes(".."))
      return julio(
        "The server cannot verify a working directory that traverses a parent directory.",
      );
    const cwd = cwdLine === undefined ? workspace : resolvePath(cwdLine, workspace, facts.home);
    if (cwd === undefined) return julio("Its working directory cannot be placed.");
    const parts = commandParts(action.input);
    if (
      parts === undefined ||
      parts.length === 0 ||
      parts.some((part) => part.some((word) => OPAQUE_WORD.test(word)))
    )
      return julio("Its command cannot be read reliably.");
    const paths = [cwd];
    for (const [name, ...words] of parts) {
      if (!name || name.includes("=")) return julio("Its command cannot be read reliably.");
      const program = name.split("/").at(-1)!;
      if (/^(?:crontab|systemctl|launchctl)$/u.test(program))
        return julio("It manages system startup or scheduled jobs.");
      if (runsInlineCode(program, words)) return julio("It can run code the server cannot check.");
      // In a plain `git push <remote> <branch>`, branch names are refs, not file operands.
      const plainGitPush =
        program === "git" &&
        words[0] === "push" &&
        /^\w[\w.-]*$/u.test(words[1] ?? "") &&
        words.slice(2).every((word) => /^\+?\w[\w./-]*(?::\w[\w./-]*)?$/u.test(word));
      const args = plainGitPush ? words.slice(0, 2) : words;
      if (sendsData(program, args)) return julio("It can send data off the machine.");
      if (name.includes("/") || name.startsWith(".") || name.startsWith("~")) paths.push(name);
      const destructive = /^(?:rm|rmdir|mv)$/u.test(program);
      const urlOperand = /^(?:curl|wget|git|rsync)$/u.test(program);
      const operands = [];
      const flags = [];
      let options = true;
      for (const word of args) {
        if (options && word === "--") {
          options = false;
          continue;
        }
        let path = word;
        if (options && word.startsWith("-")) {
          flags.push(word);
          if (!/[/=]/u.test(word)) continue;
          const value = optionPath(program, word);
          if (value === undefined)
            return julio("It has an option whose path the server cannot place.");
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
        return julio("It can remove parent directories beyond the named path.");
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
            return julio("It removes or moves a project root, worker folder or Git directory.");
          if (recursive && !inside(target, workspace))
            return julio("It recursively removes a path outside the workspace.");
        }
      }
      paths.push(...operands);
    }
    const verdict = checkPaths(paths, cwd);
    if (verdict.kind !== "bot") return verdict;
    if (parts.length > 1 || verdict.needsAuthority) {
      if (
        parts.some(
          ([name, ...words]) =>
            name === undefined ||
            !KNOWN_COMMANDS.has(name) ||
            ((name === "cp" || name === "ls") &&
              words.some((word) => /^-(?:-[a-z-]*dereference|[^-]*[HL])$/u.test(word))),
        ) ||
        /[[\]*?{}]/u.test(action.input)
      )
        return julio("The server cannot check every part or path in this command.");
    }
    return verdict;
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
    const matched = floor(paths);
    if (matched !== undefined) return julio(`It ${matched.reason}.`);
    return checkPaths([workspace, ...paths], workspace);
  }

  return julio("A Bot accepts only one command or one file change in the workspace.");
}
