// oxlint-disable effecttsgo/node-builtin-import -- Reads private local 1Password token files and macOS Keychain with permission checks, matching secrets-env.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { BotApprovalVerdict } from "./approvalClassifier.ts";
import { commandParts, readCommandPart, stripUnquotedShellComments } from "./approvalCommand.ts";
import { CREDENTIAL_PATTERN_FAMILIES } from "./credentialFloor.ts";
import { runOp, type OnePasswordRun } from "./linkedCommandOp.ts";
import { nukoLoginPath } from "./loginPath.ts";
import { nukoIsPluginUserInput } from "./pluginUserInput.ts";

export type UserInputItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_input_request" }
>;
export type DynamicToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

export const SECRETS_ENV_ALLOW_ONCE = "Allow once";
export const SECRETS_ENV_DONT_ALLOW = "Don't allow";
export const SECRETS_ENV_RUN_TOOL = "mcp__secrets-env__run_with_secrets";
export const SECRETS_ENV_WRITE_TOOL = "mcp__secrets-env__write_secrets_file";

const SECRET_NAME_PATTERN = /^(?!__proto__$)[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const SECRETS_PROMPT_PATTERN =
  /^Let Claude use ([A-Za-z_][A-Za-z0-9_]{0,127}(?:, [A-Za-z_][A-Za-z0-9_]{0,127})*) for this\?[ \t]*([\s\S]*)$/u;
const WRITE_SECRETS_BODY_PATTERN = /^They will be written into (.+)\.$/u;
const RUN_SECRETS_BODY_PREFIX = /^\r?\n\r?\n/u;
const PROJECT_TAG_PREFIX = "Claude Code/projects/";
/** Fixed vault name that `secrets-env` reads (`cli/secrets.ts: VAULT = 'Agent Secrets'`). */
const SECRETS_ENV_VAULT = "Agent Secrets";

const WINDOWS_PATH =
  /(?:^|[\s"'=(])[A-Za-z]:[\\/]|\\\\|%(?:USERPROFILE|HOMEPATH|HOMEDRIVE|APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMROOT|TEMP|TMP)%|\$env:|(?:^|[\s"'=])\.{0,2}\\/iu;

const PROTECTED_PATH =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.password-store|\.1password|\.bitwarden|\.op|keychains?|keyrings?|1password|bitwarden|keepassxc?|launchagents|launchdaemons|systemd|cron(?:[.-]\w+)?|crontab|profiles\.ini|logins\.json|places\.sqlite|key4\.db|login data(?:-journal)?|cookies(?:\.sqlite|-journal)?|local storage|session storage|web data(?:-journal)?|statev2?\.sqlite(?:-wal|-shm)?|\.bash_history|\.zsh_history|\.sh_history|\.zhistory|fish_history|\.python_history|\.node_repl_history|\.bashrc|\.bash_profile|\.bash_login|\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.zlogout|\.profile|config\.fish)(?=\/|$)|(?:^|\/)(?:bravesoftware|google\/chrome[^/]*|chrome[^/]*|chromium[^/]*|firefox|(?:com\.apple\.)?safari|ardia|vivaldi|microsoft edge|opera)(?=\/|$)|(?:^|\/)\.mozilla(?=\/|$)/iu;

const SECRET_VAR_REFERENCE =
  /\$\{?([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)[A-Za-z0-9_]*)\}?/gu;
const NON_VARIABLE_CREDENTIAL_FAMILIES = CREDENTIAL_PATTERN_FAMILIES.filter(
  (family) => family.family !== "secret-variables",
);

export type ParsedPluginSecretsPrompt =
  | {
      readonly operation: "run_with_secrets";
      readonly questionId: string;
      /** Complete set of secret names used by the tool call (prompted + previously allowed). */
      readonly secretNames: ReadonlyArray<string>;
      readonly command: string;
      readonly cwd?: string | undefined;
    }
  | {
      readonly operation: "write_secrets_file";
      readonly questionId: string;
      /** Complete set of secret names written by the tool call (prompted + previously allowed). */
      readonly secretNames: ReadonlyArray<string>;
      readonly file: string;
    };

/**
 * Recognizes a live `secrets-env` plugin `$.ui.ask(...)` prompt shape.
 * Call `bindPluginSecretsToolCall` to verify origin against the active `mcp__secrets-env__*`
 * `dynamic_tool` call and collect the complete secret set before exposing to `t3_bot_approval`.
 */
export function parsePluginSecretsPrompt(
  request:
    | Pick<
        OrchestrationV2RuntimeRequest,
        "kind" | "status" | "nativeRequestRef" | "responseCapability"
      >
    | null
    | undefined,
  item: UserInputItem | undefined,
): ParsedPluginSecretsPrompt | undefined {
  if (
    request === null ||
    request === undefined ||
    request.kind !== "user_input" ||
    request.status !== "pending" ||
    request.responseCapability.type !== "live"
  ) {
    return undefined;
  }
  if (!nukoIsPluginUserInput(request.nativeRequestRef ?? item?.nativeItemRef)) {
    return undefined;
  }
  if (item === undefined || item.questions.length !== 1) return undefined;
  const question = item.questions[0]!;
  if (question.header !== "Secrets") return undefined;
  const labels = new Set(question.options.map((option) => option.label));
  if (!labels.has(SECRETS_ENV_ALLOW_ONCE) || !labels.has(SECRETS_ENV_DONT_ALLOW)) {
    return undefined;
  }
  const match = SECRETS_PROMPT_PATTERN.exec(question.question);
  if (match === null) return undefined;
  const names = match[1]!.split(", ");
  if (names.length === 0 || names.some((name) => !SECRET_NAME_PATTERN.test(name))) {
    return undefined;
  }
  const secretNames = [...new Set(names)];
  const body = match[2]!;
  if (RUN_SECRETS_BODY_PREFIX.test(body)) {
    const command = body.replace(RUN_SECRETS_BODY_PREFIX, "");
    if (command.trim() === "") return undefined;
    return {
      operation: "run_with_secrets",
      questionId: question.id,
      secretNames,
      command,
    };
  }
  const writeMatch = WRITE_SECRETS_BODY_PATTERN.exec(body.trim());
  if (writeMatch !== null) {
    const file = writeMatch[1]!.trim();
    if (file === "") return undefined;
    return {
      operation: "write_secrets_file",
      questionId: question.id,
      secretNames,
      file,
    };
  }
  return undefined;
}

const isValidSecretName = (value: unknown): value is string =>
  typeof value === "string" && SECRET_NAME_PATTERN.test(value);

const normalizeTrailingSlash = (value: string): string => value.replace(/\/+$/u, "");

/**
 * Binds a parsed `secrets-env` prompt to the worker's active `mcp__secrets-env__*` `dynamic_tool`
 * call in the same run/turn, rejecting spoofed plugin text and recovering all `input.secrets`,
 * `input.stdin`, and `input.cwd`.
 */
export function bindPluginSecretsToolCall(
  parsed: ParsedPluginSecretsPrompt,
  dynamicTools: ReadonlyArray<DynamicToolItem>,
  context: {
    readonly runId: string | null;
    readonly providerTurnId: string | null;
    readonly workspace: string | undefined;
    readonly home: string;
    /** Include completed items when checking historical declined prompts. */
    readonly allowCompleted?: boolean;
  },
): ParsedPluginSecretsPrompt | undefined {
  const expectedToolName =
    parsed.operation === "run_with_secrets" ? SECRETS_ENV_RUN_TOOL : SECRETS_ENV_WRITE_TOOL;
  const candidates = dynamicTools.filter((item) => {
    if (item.toolName !== expectedToolName) return false;
    if (
      !context.allowCompleted &&
      item.status !== "pending" &&
      item.status !== "running" &&
      item.status !== "waiting"
    ) {
      return false;
    }
    if (context.runId !== null && item.runId !== null && item.runId !== context.runId) {
      return false;
    }
    if (
      context.providerTurnId !== null &&
      item.providerTurnId !== null &&
      item.providerTurnId !== context.providerTurnId
    ) {
      return false;
    }
    return true;
  });

  // Collect all matching active tool calls; reject ambiguous multi-call turns where two calls
  // share the command/file but differ in secrets or cwd.
  const matches: Array<ParsedPluginSecretsPrompt> = [];
  for (const candidate of candidates) {
    if (candidate.input === null || typeof candidate.input !== "object") continue;
    const rawInput = candidate.input as Record<string, unknown>;
    const rawSecrets = Array.isArray(rawInput.secrets) ? rawInput.secrets : [];
    const validSecrets = rawSecrets.filter(isValidSecretName);
    if (validSecrets.length !== rawSecrets.length) continue;

    if (parsed.operation === "run_with_secrets") {
      if (typeof rawInput.command !== "string") continue;
      if (rawInput.command.trim() !== parsed.command.trim()) continue;
      const rawStdin = rawInput.stdin;
      let stdinSecret: string | undefined;
      if (rawStdin !== undefined && rawStdin !== "") {
        if (!isValidSecretName(rawStdin)) continue;
        stdinSecret = rawStdin;
      }
      const allSecrets = [...new Set([...validSecrets, ...(stdinSecret ? [stdinSecret] : [])])];
      if (!parsed.secretNames.every((name) => allSecrets.includes(name))) continue;
      const rawCwd =
        typeof rawInput.cwd === "string" && rawInput.cwd.trim() !== "" ? rawInput.cwd : undefined;
      matches.push({
        operation: "run_with_secrets",
        questionId: parsed.questionId,
        secretNames: allSecrets,
        command: rawInput.command,
        ...(rawCwd === undefined ? {} : { cwd: rawCwd }),
      });
      continue;
    }

    // write_secrets_file
    if (typeof rawInput.file !== "string" || rawInput.file.trim() === "") continue;
    const allSecrets = [...new Set(validSecrets)];
    if (allSecrets.length === 0) continue;
    if (!parsed.secretNames.every((name) => allSecrets.includes(name))) continue;
    const promptFile = parsed.file.trim();
    const inputFile = rawInput.file.trim();
    const sameFile =
      inputFile === promptFile ||
      (context.workspace !== undefined &&
        resolvePath(inputFile, context.workspace, context.home) ===
          resolvePath(promptFile, context.workspace, context.home));
    if (!sameFile) continue;
    matches.push({
      operation: "write_secrets_file",
      questionId: parsed.questionId,
      secretNames: allSecrets,
      file: promptFile,
    });
  }
  if (matches.length === 0) return undefined;
  const firstFingerprint = pluginSecretsFingerprint(matches[0]!);
  if (matches.some((match) => pluginSecretsFingerprint(match) !== firstFingerprint)) {
    return undefined;
  }
  return matches[matches.length - 1];
}

/** Matches `secrets-env`'s project tag sanitization (`hooks/register.ts`). */
export function secretsEnvProjectTagName(workspaceRoot: string | undefined): string | undefined {
  if (workspaceRoot === undefined) return undefined;
  const trimmed = workspaceRoot.replace(/[\\/]+$/u, "");
  const base = trimmed.split(/[\\/]/u).filter(Boolean).pop();
  if (base === undefined || base === "") return undefined;
  return base.replace(/[^\w.-]/gu, "-").slice(0, 100);
}

const sanitizeProjectTag = (name: string): string | undefined => {
  const sanitized = name.replace(/[^\w.-]/gu, "-").slice(0, 100);
  return sanitized === "" ? undefined : sanitized;
};

/** Extracts the repository name from a git remote URL (e.g. `org/repo.git` -> `repo`). */
export function gitRepoNameFromRemoteUrl(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/[\\/]+$/u, "");
  if (trimmed === "") return undefined;
  const lastSegment = trimmed.split(/[/:]/u).filter(Boolean).pop();
  if (lastSegment === undefined) return undefined;
  const withoutGit = lastSegment.replace(/\.git$/iu, "");
  return sanitizeProjectTag(withoutGit);
}

/** Normalizes a git remote URL to a canonical `host/org/repo` identity for repo comparison. */
export function normalizeGitRemoteIdentity(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl
    .trim()
    .replace(/[\\/]+$/u, "")
    .replace(/\.git$/iu, "");
  if (trimmed === "") return undefined;
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]+@)?([^/\s]+)\/(.+)$/iu.exec(trimmed);
  if (url !== null) {
    return `${url[1]!.toLowerCase()}/${url[2]!.replace(/^\/+/u, "").toLowerCase()}`;
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/u.exec(trimmed);
  if (scp !== null) {
    return `${scp[1]!.toLowerCase()}/${scp[2]!.replace(/^\/+/u, "").toLowerCase()}`;
  }
  return trimmed.toLowerCase();
}

function readGitOriginRemote(dir: string):
  | {
      readonly repoName: string;
      readonly identity: string;
    }
  | undefined {
  try {
    if (!NodeFS.existsSync(dir)) return undefined;
    const result = NodeChildProcess.spawnSync("git", ["-C", dir, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_500,
    });
    if (result.status !== 0) return undefined;
    const repoName = gitRepoNameFromRemoteUrl(result.stdout);
    const identity = normalizeGitRemoteIdentity(result.stdout);
    return repoName !== undefined && identity !== undefined ? { repoName, identity } : undefined;
  } catch {
    return undefined;
  }
}

export type ResolvedProjectTagResult =
  | { readonly ok: true; readonly tag: string }
  | { readonly ok: false; readonly reason: "missing" | "checkout_mismatch" };

/**
 * Resolves the effective `secrets-env` project tag (`repo?.name ?? basename(root)`).
 * Fails closed with `checkout_mismatch` when the worker's git origin differs from the project's.
 */
export function resolveSecretsEnvProjectTag(
  workspaceRoot: string | undefined,
  workerWorkspace?: string | undefined,
): ResolvedProjectTagResult {
  if (workspaceRoot === undefined) return { ok: false, reason: "missing" };
  const rootOrigin = readGitOriginRemote(workspaceRoot);
  const rootTag = rootOrigin?.repoName ?? secretsEnvProjectTagName(workspaceRoot);
  if (rootTag === undefined) return { ok: false, reason: "missing" };
  if (workerWorkspace !== undefined && workerWorkspace !== workspaceRoot) {
    const workerOrigin = readGitOriginRemote(workerWorkspace);
    if (
      (rootOrigin !== undefined &&
        workerOrigin === undefined &&
        NodeFS.existsSync(workerWorkspace)) ||
      (workerOrigin !== undefined &&
        ((rootOrigin !== undefined && workerOrigin.identity !== rootOrigin.identity) ||
          workerOrigin.repoName !== rootTag))
    ) {
      return { ok: false, reason: "checkout_mismatch" };
    }
  }
  return { ok: true, tag: rootTag };
}

export type ProjectSecretsLookupResult =
  | { readonly ok: true; readonly names: ReadonlySet<string> }
  | { readonly ok: false };

/**
 * Injectable service that resolves which secret names in 1Password are tagged for a project
 * (`Claude Code/projects/<project>`). Defaults to querying `op item list` (titles + tags only,
 * never secret values) with a short in-memory cache.
 */
export class NukoProjectSecretsLookup extends Context.Service<
  NukoProjectSecretsLookup,
  {
    readonly listProjectSecrets: (
      projectTagName: string,
      wantedNames: ReadonlyArray<string>,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProjectSecretsLookupResult>;
  }
>()("t3/nuko/pluginSecretsApproval/NukoProjectSecretsLookup") {}

interface ListedOpItem {
  readonly title: string;
  readonly tags: ReadonlyArray<string>;
}

const CACHE_TTL_MS = 60_000;
const REFRESH_COOLDOWN_MS = 15_000;

interface CachedVaultList {
  readonly vaultId: string | undefined;
  readonly items: ReadonlyArray<ListedOpItem>;
  readonly fetchedAt: number;
}

const vaultListCache = new Map<string, CachedVaultList>();

function isPrivateFile(filePath: string): boolean {
  try {
    const stat = NodeFS.lstatSync(filePath);
    const uid = process.getuid?.();
    return stat.isFile() && (stat.mode & 0o077) === 0 && (uid === undefined || stat.uid === uid);
  } catch {
    return false;
  }
}

function readTokenFile(filePath: string, isEnvFile: boolean): string | undefined {
  if (!isPrivateFile(filePath)) return undefined;
  try {
    const text = NodeFS.readFileSync(filePath, "utf8");
    if (!isEnvFile) return text.trim() || undefined;
    const line = text
      .split("\n")
      .find((entry) => /^\s*(?:export\s+)?OP_SERVICE_ACCOUNT_TOKEN=/u.test(entry));
    if (line === undefined) return undefined;
    const value = line
      .slice(line.indexOf("=") + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/u, "$2");
    return value || undefined;
  } catch {
    return undefined;
  }
}

function readMacKeychainToken(platform: NodeJS.Platform): string | undefined {
  if (platform !== "darwin") return undefined;
  try {
    const result = NodeChildProcess.spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "1password-service-account", "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000 },
    );
    const token = result.status === 0 ? result.stdout.trim() : "";
    return token || undefined;
  } catch {
    return undefined;
  }
}

function resolveOpServiceAccountToken(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const fromEnv = environment.OP_SERVICE_ACCOUNT_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const fromKeychain = readMacKeychainToken(platform);
  if (fromKeychain) return fromKeychain;
  const home = environment.HOME || NodeOS.homedir();
  const configRoot = environment.XDG_CONFIG_HOME || NodePath.join(home, ".config");
  return (
    readTokenFile(NodePath.join(configRoot, "secrets-env", "op.env"), true) ??
    readTokenFile(NodePath.join(configRoot, "op", "service-account-token"), false)
  );
}

/**
 * Computes the project-scoped secret names from a 1Password vault item list, matching
 * `secrets-env`'s `scopeOf` + `itemFor` rules (exact title match within the project tag,
 * rejecting case clashes or duplicate titles for the same name).
 */
export function projectSecretNamesFromVaultItems(
  items: ReadonlyArray<ListedOpItem>,
  projectTagName: string,
): ReadonlySet<string> {
  const targetTag = `${PROJECT_TAG_PREFIX}${projectTagName}`;
  const inProject = items.filter((item) => item.tags.includes(targetTag));
  const countsByLower = new Map<string, number>();
  for (const item of inProject) {
    const lower = item.title.toLowerCase();
    countsByLower.set(lower, (countsByLower.get(lower) ?? 0) + 1);
  }
  const result = new Set<string>();
  for (const item of inProject) {
    if (countsByLower.get(item.title.toLowerCase()) === 1 && SECRET_NAME_PATTERN.test(item.title)) {
      result.add(item.title);
    }
  }
  return result;
}

/** Queries 1Password `op item list` (titles + tags only, never values) with bounded caching. */
export async function listOnePasswordProjectSecrets(
  projectTagName: string,
  wantedNames: ReadonlyArray<string>,
  options: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly run?: OnePasswordRun;
    readonly now?: () => number;
    readonly bypassCache?: boolean;
    readonly fresh?: boolean;
  } = {},
): Promise<ProjectSecretsLookupResult> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const token = resolveOpServiceAccountToken(environment, platform);
  if (token === undefined) return { ok: false };
  const vault = SECRETS_ENV_VAULT;
  const now = options.now ?? Date.now;
  const currentTime = now();
  const cacheKey = `${vault}\0${token.length}\0${token.slice(0, 8)}\0${token.slice(-8)}`;
  const cached = options.bypassCache ? undefined : vaultListCache.get(cacheKey);
  if (!options.fresh && cached !== undefined && currentTime - cached.fetchedAt < CACHE_TTL_MS) {
    const names = projectSecretNamesFromVaultItems(cached.items, projectTagName);
    const allPresent = wantedNames.every((name) => names.has(name));
    if (allPresent || currentTime - cached.fetchedAt < REFRESH_COOLDOWN_MS) {
      return { ok: true, names };
    }
  }
  const run = options.run ?? runOp;
  const signal = options.signal ?? AbortSignal.timeout(10_000);
  const vaultArg = cached?.vaultId ?? vault;
  const listed = await run(
    ["--cache=false", "item", "list", "--vault", vaultArg, "--format", "json"],
    {
      env: {
        PATH: environment.PATH,
        HOME: environment.HOME,
        OP_SERVICE_ACCOUNT_TOKEN: token,
        OP_BIOMETRIC_UNLOCK_ENABLED: "false",
      },
      signal,
      stdin: "",
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (!listed.ok) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(listed.stdout);
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(parsed)) return { ok: false };
  let vaultId = cached?.vaultId;
  const items: Array<ListedOpItem> = [];
  for (const raw of parsed) {
    if (raw === null || typeof raw !== "object") continue;
    const title = Reflect.get(raw, "title");
    if (typeof title !== "string" || title === "") continue;
    const rawTags = Reflect.get(raw, "tags");
    const tags = Array.isArray(rawTags)
      ? rawTags.filter((tag): tag is string => typeof tag === "string")
      : [];
    if (vaultId === undefined) {
      const rawVault = Reflect.get(raw, "vault");
      const rawVaultId =
        rawVault !== null && typeof rawVault === "object" ? Reflect.get(rawVault, "id") : undefined;
      if (typeof rawVaultId === "string" && /^[a-z0-9]+$/u.test(rawVaultId)) {
        vaultId = rawVaultId;
      }
    }
    items.push({ title, tags });
  }
  if (!options.bypassCache) {
    vaultListCache.set(cacheKey, { vaultId, items, fetchedAt: currentTime });
  }
  return { ok: true, names: projectSecretNamesFromVaultItems(items, projectTagName) };
}

export const lookupProjectSecrets = Effect.fn("Nuko.lookupProjectSecrets")(function* (
  projectTagName: string | undefined,
  wantedNames: ReadonlyArray<string>,
  options?: { readonly fresh?: boolean },
) {
  if (projectTagName === undefined || wantedNames.length === 0) {
    return { ok: false } satisfies ProjectSecretsLookupResult;
  }
  const override = yield* Effect.serviceOption(NukoProjectSecretsLookup);
  if (override._tag === "Some") {
    return yield* override.value.listProjectSecrets(projectTagName, wantedNames, options);
  }
  const path = yield* nukoLoginPath();
  const platform = yield* HostProcess.Platform;
  const environment = { ...process.env, PATH: path };
  return yield* Effect.tryPromise({
    try: (signal) =>
      listOnePasswordProjectSecrets(projectTagName, wantedNames, {
        environment,
        platform,
        signal,
        ...(options?.fresh === undefined ? {} : { fresh: options.fresh }),
      }),
    catch: () => ({ ok: false as const }),
  }).pipe(Effect.orElseSucceed(() => ({ ok: false as const })));
});

const ownerOnly = (reason: string): BotApprovalVerdict => ({ kind: "owner", reason });

function resolvePath(filePath: string, from: string, home: string): string | undefined {
  let absolute = filePath;
  const homePrefix = /^(?:~|\$\{?HOME\}?)(?=\/|$)/u.exec(filePath);
  if (homePrefix !== null) absolute = home + filePath.slice(homePrefix[0].length);
  else if (filePath.startsWith("~")) return undefined;
  else if (!filePath.startsWith("/")) absolute = `${from}/${filePath}`;
  const parts: Array<string> = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

const inside = (candidate: string | undefined, root: string) =>
  candidate !== undefined && (candidate === root || candidate.startsWith(`${root}/`));

export function isManagedWorktreeWorkspace(
  workspace: string,
  home: string,
  worktreesDir?: string | undefined,
): boolean {
  const cleanHome = normalizeTrailingSlash(home);
  const cleanWorkspace = normalizeTrailingSlash(workspace);
  if (!cleanWorkspace.startsWith("/") || cleanWorkspace.split("/").includes("..")) return false;
  const bases = [`${cleanHome}/.nuko/worktrees/`, `${cleanHome}/.t3/worktrees/`];
  if (worktreesDir !== undefined && worktreesDir.trim() !== "") {
    bases.push(`${normalizeTrailingSlash(worktreesDir)}/`);
  }
  return bases.some(
    (base) => cleanWorkspace.startsWith(base) && cleanWorkspace.length > base.length,
  );
}

const isProtectedPath = (
  candidate: string,
  facts: {
    readonly home: string;
    readonly statePaths?: ReadonlyArray<string>;
    readonly appHome?: string;
    readonly worktreesDir?: string;
    readonly secretsPaths: ReadonlyArray<string>;
    readonly managedWorkspace?: string;
  },
): boolean => {
  const appHomes = [`${facts.home}/.nuko`, `${facts.home}/.t3`, facts.appHome].filter(
    (root): root is string => root !== undefined && root !== "",
  );
  const inManagedWorkspace =
    facts.managedWorkspace !== undefined && inside(candidate, facts.managedWorkspace);
  return (
    candidate === "/" ||
    candidate === facts.home ||
    /^(?:\/etc\/(?:profile(?:\.d)?|bash\.bashrc|zsh)(?:\/|$)|\/var\/spool\/cron(?:\/|$))/u.test(
      candidate,
    ) ||
    (facts.statePaths ?? []).some((root) => root !== "" && inside(candidate, root)) ||
    facts.secretsPaths.some((root) => root !== "" && inside(candidate, root)) ||
    PROTECTED_PATH.test(candidate) ||
    /(?:^|\/)\.git(?:\/|$)/iu.test(candidate) ||
    (!inManagedWorkspace && appHomes.some((root) => inside(candidate, root)))
  );
};

function otherCredentialReason(
  commandText: string,
  allowedSecretNames: ReadonlySet<string>,
  secretsPaths: ReadonlyArray<string>,
): string | undefined {
  const unquoted = commandText.replace(/\\(.)/gu, "$1").replace(/["'`]/gu, "");
  const slashed = commandText
    .replace(/["'`]/gu, "")
    .replace(/\\/gu, "/")
    .replace(/%USERPROFILE%|\$env:USERPROFILE|\$HOME/giu, "~");
  const normalizedCandidates = [commandText, unquoted, slashed].map((candidate) =>
    candidate.toLowerCase(),
  );
  if (
    secretsPaths.some((secretPath) => {
      if (secretPath === "") return false;
      const lower = secretPath.toLowerCase();
      const slashedLower = lower.replace(/\\/gu, "/");
      return normalizedCandidates.some(
        (candidate) => candidate.includes(lower) || candidate.includes(slashedLower),
      );
    })
  ) {
    return "It reads Nuko's own secrets.";
  }
  const family = NON_VARIABLE_CREDENTIAL_FAMILIES.find((candidate) =>
    candidate.patterns.some(
      (pattern) => pattern.test(commandText) || pattern.test(unquoted) || pattern.test(slashed),
    ),
  );
  if (family !== undefined) return `It ${family.reason}.`;
  // Block referencing any other secret-named env variable not authorized by this prompt.
  const outsideVars = new Set<string>();
  for (const source of [commandText, unquoted]) {
    for (const match of source.matchAll(SECRET_VAR_REFERENCE)) {
      const name = match[1]!;
      if (!allowedSecretNames.has(name)) outsideVars.add(name);
    }
  }
  if (outsideVars.size > 0) {
    return `It references a secret variable outside this approval: ${[...outsideVars].join(", ")}.`;
  }
  // Indirect variable expansion (${!VAR}) can read arbitrary environment variables.
  if (/\$\{![^}]+\}/u.test(commandText)) {
    return "It uses indirect environment variable expansion, which a Bot cannot verify.";
  }
  return undefined;
}

const SYSTEM_PRIVILEGE_PROGRAMS = new Set([
  "sudo",
  "su",
  "passwd",
  "chpasswd",
  "usermod",
  "useradd",
  "userdel",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "telnet",
  "ftp",
  "crontab",
  "systemctl",
  "launchctl",
  "osascript",
  "eval",
  "exec",
  "source",
  ".",
]);

const OPAQUE_SHELL_INVOCATION =
  /(?:^|[;&|(\s])(?:bash|sh|zsh|dash|fish)\s+(?:-[^-]*c|--command(?:=|\s))/u;

const SENSITIVE_SCRIPT_NAME =
  /(?:^|[\s"'=/])[\w./-]*(?:deploy|release|publish|migrate|billing|charge|refund|payout|prod(?:uction)?|auth[-_]?rotate|account[-_]?delete)[\w.-]*\.(?:sh|bash|zsh|mjs|cjs|js|ts|py|rb)\b/iu;

const PROD_FLAG_PATTERN =
  /(?:^|\s)(?:--prod\b|--production\b|--auto-submit\b|--(?:env|profile|stage|target)(?:=|\s+)prod(?:uction)?\b)/iu;

const HTTP_DELETE_PATTERN =
  /(?:^|\s)(?:-[A-Za-z]*X|--request|--method)(?:=|\s+)DELETE\b|["']?method["']?\s*:\s*["']DELETE["']/iu;

const HTTP_MUTATION_PATTERN =
  /(?:^|\s)(?:-[A-Za-z]*[TdF]|--(?:request|method)(?:=|\s+)(?:POST|PUT|PATCH)|-[A-Za-z]*X(?:POST|PUT|PATCH)\b|--data(?:-[a-z-]+)?(?:=|\s)|--json(?:=|\s)|--form(?:-string)?(?:=|\s)|--upload-file(?:=|\s))|["']?method["']?\s*:\s*["'](?:POST|PUT|PATCH)["']/iu;

const SENSITIVE_HTTP_MUTATION_TARGET =
  /(?:api\.stripe\.com|api\.clerk\.[a-z]+|auth0\.com|api\.github\.com|api\.cloudflare\.com|api\.vercel\.com|api\.netlify\.com|api\.railway\.app|api\.fly\.io|api\.resend\.com|api\.twilio\.com|api\.sendgrid\.com|api\.postmarkapp\.com|\/(?:billing|charges|refunds|payouts|subscriptions|invoices|payments?|checkout|customers|accounts|users?|members|roles|permissions|api-keys|apikeys|keys|gpg_keys|ssh_signing_keys|tokens?|service-accounts|credentials|invites|passwords?|mfa|sso|dns|domains|zones|deployments?|deploys?|releases?|secrets|production|prod|emails|messages|sms)(?:\/|[?#\s"'`]|$))/iu;

const OAUTH_TOKEN_URL = /https?:\/\/[^\s"'`]+\/oauth2?\/token(?:[?#][^\s"'`]*)?/giu;
const SAFE_REDIRECT_TARGET = /^(?:\/dev\/(?:null|stdout|stderr)|&\d+)$/u;
const CURL_WGET_FILE_OUTPUT_FLAGS = new Set([
  "-o",
  "--output",
  "-O",
  "--remote-name",
  "--remote-name-all",
  "-D",
  "--dump-header",
  "-c",
  "--cookie-jar",
  "--trace",
  "--trace-ascii",
  "--output-document",
]);

const ACCOUNT_AUTH_BILLING_PROD_PATTERNS: ReadonlyArray<{
  readonly reason: string;
  readonly pattern: RegExp;
}> = [
  {
    reason: "It targets production or submits a release.",
    pattern: PROD_FLAG_PATTERN,
  },
  {
    reason: "It runs a nested shell command that the server cannot inspect.",
    pattern: OPAQUE_SHELL_INVOCATION,
  },
  {
    reason: "It runs a deploy, release, billing, or production script.",
    pattern: SENSITIVE_SCRIPT_NAME,
  },
  {
    reason: "It changes deployments, domains, billing, or environment secrets on Vercel.",
    pattern:
      /\bvercel\s+(?:deploy|env\s+(?:add|rm|remove|pull)|domains?|teams?|billing|promote|rollback|alias|projects?\s+(?:add|rm|remove)|certs?|dns|login|logout)\b/iu,
  },
  {
    reason: "It deploys or changes environment variables on Convex.",
    pattern: /\bconvex\s+(?:deploy|env\s+(?:set|remove|unset)|import|login|logout)\b/iu,
  },
  {
    reason: "It submits, updates, or changes credentials or secrets on EAS.",
    pattern:
      /\beas\s+(?:submit|credentials|secret:(?:create|delete|push)|env:(?:create|update|delete|push)|update|account|login|logout)\b/iu,
  },
  {
    reason: "It deploys or changes secrets, apps, or billing on Fly.io.",
    pattern:
      /\bfly(?:ctl)?\s+(?:deploy|secrets|apps\s+destroy|orgs?|billing|auth|tokens?|certs?|ips?)\b/iu,
  },
  {
    reason: "It deploys or changes variables or domains on Railway.",
    pattern: /\brailway\s+(?:up|deploy|variables\s+(?:set|delete)|domain|delete|login|logout)\b/iu,
  },
  {
    reason: "It deploys, publishes, or changes secrets or remote data with Wrangler.",
    pattern:
      /\bwrangler\s+(?:deploy|publish|secret|delete|kv\s+[^\n;|&]*\b(?:put|delete)\b|r2\s+[^\n;|&]*\b(?:put|delete)\b|d1\s+execute\b[^\n;|&]*--remote\b|login|logout)\b/iu,
  },
  {
    reason: "It publishes a package, container, or release.",
    pattern:
      /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:publish|unpublish|owner|access|token)|gh\s+release\s+(?:create|delete|edit)|docker\s+push|cargo\s+publish|twine\s+upload)\b/iu,
  },
  {
    reason: "It changes GitHub auth, secrets, or account keys.",
    pattern: /\bgh\s+(?:auth|secret|variable|ssh-key|gpg-key)\b/iu,
  },
  {
    reason: "It changes 1Password accounts, vaults, or items.",
    pattern:
      /\bop\s+(?:item\s+(?:create|edit|delete)|user|group|vault|service-account|account|signin|signout)\b/iu,
  },
  {
    reason: "It changes cloud IAM, auth, billing, DNS, or secrets.",
    pattern:
      /\b(?:aws\s+(?:iam|organizations|billing|budgets|ce|route53|account|cognito|kms|secretsmanager\s+(?:create|put|update|delete|rotate))|gcloud\s+(?:iam|auth|billing|dns|organizations|projects\s+(?:create|delete))|az\s+(?:ad|role|billing|account|keyvault\s+secret\s+(?:set|delete|purge))|supabase\s+(?:db\s+(?:push|reset)|functions\s+deploy|secrets|projects|orgs|login|logout))\b/iu,
  },
  {
    reason: "It mutates Stripe billing resources.",
    pattern:
      /\bstripe\s+(?!(?:get|list|logs|status|whoami|events|listen|version)\b)(?:post|delete|charges|refunds|payouts|subscriptions|customers|products|prices|payment_intents|invoices|billing_portal|webhook_endpoints|login|logout)\b/iu,
  },
  {
    reason: "It mutates cluster or infrastructure deployments.",
    pattern:
      /\b(?:kubectl\s+(?:apply|create|delete|patch|replace|scale|rollout|set|edit|drain|cordon|uncordon|taint|label|annotate|expose|run|exec|cp|autoscale)|helm\s+(?:install|upgrade|uninstall|delete|rollback)|(?:terraform|tofu)\s+(?:apply|destroy|import|taint|untaint|state\s+(?:rm|mv|push|replace-provider))|pulumi\s+(?:up|destroy|refresh|state)|ansible-playbook)\b/iu,
  },
  {
    reason: "It sends an HTTP DELETE request.",
    pattern: HTTP_DELETE_PATTERN,
  },
];

function writesOutputToFile(
  program: string,
  words: ReadonlyArray<string>,
  redirects: ReadonlyArray<{ readonly value: string; readonly operator?: string | undefined }>,
): boolean {
  if (program === "tee") return true;
  for (const redirect of redirects) {
    const op = redirect.operator ?? "";
    if (!op.includes(">")) continue;
    if (op.endsWith(">&") && /^\d+$/u.test(redirect.value)) continue;
    if (!SAFE_REDIRECT_TARGET.test(redirect.value)) return true;
  }
  if (program === "curl" || program === "wget") {
    for (let index = 0; index < words.length; index += 1) {
      const arg = words[index]!;
      if (CURL_WGET_FILE_OUTPUT_FLAGS.has(arg)) {
        const next = words[index + 1];
        if (
          (arg === "-o" || arg === "--output" || arg === "-O" || arg === "--output-document") &&
          (next === "-" || next === "/dev/null")
        ) {
          index += 1;
          continue;
        }
        return true;
      }
      if (
        /^--(?:output|output-document|dump-header|cookie-jar|trace|trace-ascii)=(.+)$/u.test(arg)
      ) {
        const value = arg.slice(arg.indexOf("=") + 1);
        if (value !== "-" && value !== "/dev/null") return true;
      }
      if (/^-[A-Za-z]*[oODc]/u.test(arg) && !arg.startsWith("--")) {
        const attached = arg.slice(arg.search(/[oODc]/u) + 1);
        const target = attached === "" ? words[index + 1] : attached;
        if (target !== "-" && target !== "/dev/null") return true;
      }
    }
  }
  return false;
}

function extractProgramAndArgs(
  args: ReadonlyArray<{ readonly value: string }>,
): { readonly program: string; readonly words: ReadonlyArray<string> } | undefined {
  let index = 0;
  while (index < args.length) {
    const val = args[index]!.value;
    if (val === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(val)) {
      index += 1;
      continue;
    }
    break;
  }
  const name = args[index]?.value;
  if (name === undefined || name === "") return undefined;
  return {
    program: name.split("/").at(-1) ?? name,
    words: args.slice(index + 1).map((word) => word.value),
  };
}

/**
 * Hard server-side guard: commands that change accounts, auth, billing, or production, or write
 * secret-bearing output to files on disk, stay owner-only even when using project secrets.
 */
export function pluginSecretsRiskReason(command: string): string | undefined {
  const stripped = stripUnquotedShellComments(command);
  const inspected = stripped ?? command;
  const shellParts = stripped === undefined ? undefined : commandParts(stripped);
  if (shellParts !== undefined) {
    for (const shellPart of shellParts) {
      const part = readCommandPart(stripped!, shellPart);
      const raw = extractProgramAndArgs(shellPart.args);
      const program =
        part !== undefined ? (part.name.split("/").at(-1) ?? part.name) : raw?.program;
      const words = part !== undefined ? part.words : (raw?.words ?? []);
      if (program !== undefined && SYSTEM_PRIVILEGE_PROGRAMS.has(program)) {
        return `It runs ${program}, which only the owner can approve with secrets.`;
      }
      if (writesOutputToFile(program ?? "", words, shellPart.redirects)) {
        return "It writes command output to a file on disk, which could persist secret values.";
      }
      const segment = shellPart.args.map((word) => word.value).join(" ");
      const segmentWithoutOAuth = segment.replace(OAUTH_TOKEN_URL, "");
      if (
        HTTP_MUTATION_PATTERN.test(segment) &&
        SENSITIVE_HTTP_MUTATION_TARGET.test(segmentWithoutOAuth)
      ) {
        return "It sends a write request to an account, auth, billing, production, or outbound-send endpoint.";
      }
    }
  } else {
    if (/(?:^|[^0-9&])>(?!&\d+\b)/u.test(inspected)) {
      return "It redirects output in a shell command the server could not parse.";
    }
    if (HTTP_MUTATION_PATTERN.test(inspected) && SENSITIVE_HTTP_MUTATION_TARGET.test(inspected)) {
      return "It sends a write request to an account, auth, billing, production, or outbound-send endpoint.";
    }
  }
  if (
    /(?:^|[;&|(\s])(?:sudo|su|passwd|chpasswd|usermod|useradd|userdel|ssh|scp|sftp|rsync|nc|ncat|netcat|socat|telnet|ftp|crontab|systemctl|launchctl|osascript|eval|exec|source|tee)\b/u.test(
      inspected,
    )
  ) {
    return "It runs a privileged, remote-shell, raw-network, file-writing, or persistence command.";
  }
  for (const rule of ACCOUNT_AUTH_BILLING_PROD_PATTERNS) {
    if (rule.pattern.test(inspected)) return rule.reason;
  }
  return undefined;
}

export interface PluginSecretsApprovalFacts {
  readonly parsed: ParsedPluginSecretsPrompt;
  readonly workspace: string | undefined;
  readonly home: string;
  readonly secretsPaths: ReadonlyArray<string>;
  readonly statePaths?: ReadonlyArray<string>;
  readonly appHome?: string;
  readonly worktreesDir?: string;
  readonly inspectPath?: (filePath: string) => void;
  /** Whether the worker was launched by this Bot (not merely dragged/grouped under it). */
  readonly launchedByBot: boolean;
  /** Whether the worker's project is on this Bot's configured project list (or homeProject). */
  readonly workerInBotProjects: boolean;
  /** True when the worker checkout's git origin differs from the registered project's repo. */
  readonly projectCheckoutMismatch?: boolean;
  /** Project-tagged secret names in 1Password (`Claude Code/projects/<project>`). */
  readonly projectSecrets: ProjectSecretsLookupResult;
}

/**
 * Classifies a `secrets-env` prompt for a Bot's worker: requires launch provenance, owned project
 * membership, and every tool-call secret tagged for that project in 1Password. Outside secrets,
 * unlaunched/unowned threads, and account/auth/billing/production commands stay `owner`.
 */
export function classifyPluginSecretsApproval(
  facts: PluginSecretsApprovalFacts,
): BotApprovalVerdict {
  const { parsed } = facts;
  if (!facts.launchedByBot) {
    return ownerOnly("This thread was not launched by this Bot.");
  }
  if (!facts.workerInBotProjects) {
    return ownerOnly("This worker's project is not on this Bot's project list.");
  }
  if (facts.projectCheckoutMismatch === true) {
    return ownerOnly("The worker's git checkout does not match this project's repository.");
  }
  const projectSecrets = facts.projectSecrets;
  if (!projectSecrets.ok) {
    return ownerOnly(
      "The server could not verify these project secrets in 1Password (a 1Password service-account token is required via OP_SERVICE_ACCOUNT_TOKEN, Keychain 1password-service-account, or ~/.config/secrets-env/op.env).",
    );
  }
  const outside = parsed.secretNames.filter((name) => !projectSecrets.names.has(name));
  if (outside.length > 0) {
    return ownerOnly(`It uses secrets outside this project: ${outside.join(", ")}.`);
  }

  const workspace = facts.workspace?.replace(/\/+$/u, "");
  if (workspace === undefined || workspace === "") {
    return ownerOnly("The worker has no workspace.");
  }
  const managedWorkspace = isManagedWorktreeWorkspace(workspace, facts.home, facts.worktreesDir)
    ? workspace
    : undefined;
  const pathFacts = { ...facts, ...(managedWorkspace === undefined ? {} : { managedWorkspace }) };
  if (
    !workspace.startsWith("/") ||
    inside(facts.home, workspace) ||
    isProtectedPath(workspace, pathFacts)
  ) {
    return ownerOnly("The worker's workspace cannot be used as an approval scope.");
  }

  if (parsed.operation === "write_secrets_file") {
    return ownerOnly(
      "Writing secrets into a file on disk stays owner-only because later commands can reuse those values without another approval.",
    );
  }

  // run_with_secrets
  if (parsed.command.length > 4_000) {
    return ownerOnly("The command is too long for the Bot to inspect in full.");
  }
  if (parsed.cwd !== undefined) {
    if (WINDOWS_PATH.test(parsed.cwd) || parsed.cwd.includes("\\")) {
      return ownerOnly("It uses Windows paths, which a Bot cannot check.");
    }
    if (parsed.cwd.split("/").includes("..")) {
      return ownerOnly(
        "The server cannot verify a working directory that traverses a parent directory.",
      );
    }
    const resolvedCwd = resolvePath(parsed.cwd, workspace, facts.home);
    if (resolvedCwd === undefined) return ownerOnly("Its working directory cannot be placed.");
    if (isProtectedPath(resolvedCwd, pathFacts)) {
      return ownerOnly("Its working directory is a protected path.");
    }
    if (!inside(resolvedCwd, workspace)) {
      return ownerOnly(`Its working directory is outside the workspace: ${parsed.cwd}`);
    }
    facts.inspectPath?.(resolvedCwd);
  }
  if (WINDOWS_PATH.test(parsed.command)) {
    return ownerOnly("It uses Windows paths, which a Bot cannot check.");
  }
  const allowedNames = new Set(parsed.secretNames);
  const credentialReason = otherCredentialReason(parsed.command, allowedNames, facts.secretsPaths);
  if (credentialReason !== undefined) return ownerOnly(credentialReason);
  if (PROTECTED_PATH.test(parsed.command)) {
    return ownerOnly("It names a protected path.");
  }
  const risk = pluginSecretsRiskReason(parsed.command);
  if (risk !== undefined) return ownerOnly(risk);

  return { kind: "bot" };
}

/** Stable fingerprint for tracking declined `secrets-env` approvals on the same worker. */
export function pluginSecretsFingerprint(parsed: ParsedPluginSecretsPrompt): string {
  const names = [...parsed.secretNames].toSorted().join(",");
  const target =
    parsed.operation === "run_with_secrets"
      ? `${parsed.cwd ?? ""}\0${parsed.command.trim().replace(/\s+/gu, " ")}`
      : parsed.file.trim();
  return `secrets-env:${parsed.operation}:${names}:${target}`;
}

/** True when a resolved `user_input_request` item was declined by the approver. */
export function pluginSecretsWasDeclined(item: UserInputItem | undefined): boolean {
  const answers = item?.questionAnswer?.answers;
  if (answers === undefined) return false;
  return Object.values(answers).some(
    (value) =>
      value === SECRETS_ENV_DONT_ALLOW ||
      (Array.isArray(value) && value.includes(SECRETS_ENV_DONT_ALLOW)),
  );
}

export type NukoPluginWakePromptKind = "none" | "user_only" | "bot_approval" | "pending_item";

/**
 * Classifies a pending `user_input` request for local Bot wake routing: `"bot_approval"` for a
 * live `secrets-env` prompt, `"pending_item"` when the request landed before its card,
 * `"user_only"` for other Claude plugin prompts, or `"none"` for ordinary questions.
 */
export const nukoClassifyPluginWakePrompt = <E, R>(
  projectionStore: {
    readonly getRuntimeRequest: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<OrchestrationV2RuntimeRequest | undefined, E, R>;
    readonly getRuntimeResponseContext?: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<
      {
        readonly request: OrchestrationV2RuntimeRequest | undefined;
        readonly item: OrchestrationV2TurnItem | undefined;
      },
      E,
      R
    >;
  },
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): Effect.Effect<NukoPluginWakePromptKind, never, R> => {
  const fromContext =
    typeof projectionStore.getRuntimeResponseContext === "function"
      ? projectionStore.getRuntimeResponseContext(threadId, requestId).pipe(
          Effect.map(({ request, item }): NukoPluginWakePromptKind => {
            if (!nukoIsPluginUserInput(request?.nativeRequestRef ?? item?.nativeItemRef)) {
              return "none";
            }
            if (item === undefined) return "pending_item";
            const userInputItem = item.type === "user_input_request" ? item : undefined;
            return parsePluginSecretsPrompt(request, userInputItem) !== undefined
              ? "bot_approval"
              : "user_only";
          }),
        )
      : undefined;
  const fallback = projectionStore
    .getRuntimeRequest(threadId, requestId)
    .pipe(
      Effect.map((request): NukoPluginWakePromptKind =>
        nukoIsPluginUserInput(request?.nativeRequestRef) ? "pending_item" : "none",
      ),
    );
  return (
    fromContext !== undefined ? fromContext.pipe(Effect.catchCause(() => fallback)) : fallback
  ).pipe(Effect.orElseSucceed(() => "none" as const));
};

/**
 * Local Bot wake when a Claude plugin request arrives before its question item: tells the owning
 * Bot to check `t3_bot_approval` first and treat anything not listed there as a user-only card.
 */
export const nukoWorkerPluginMaybeSecretsWake = (thread: string, threadId: string): string =>
  `${thread}: is waiting on a plugin approval prompt. Check t3_bot_approval (action list, threadId ${threadId}) first: if it is a secrets approval for your project, handle it there; otherwise it is a user-only approval prompt; you cannot answer it with t3_pending_request, so tell the user to answer it directly on ${thread}'s card.`;
