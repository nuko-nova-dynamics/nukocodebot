/**
 * The Agent SDK passes settings as inline JSON on argv, which every user can read (`ps`).
 * Settings whose `env` can hold a proxy token go in a private file; argv gets its path.
 */
// oxlint-disable effecttsgo/node-builtin-import -- The SDK's spawn callback is synchronous, so the file is written synchronously.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

export interface PrivateSettingsHost {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  /** Undefined where the platform has no POSIX user id (Windows). */
  readonly uid: number | undefined;
  /** Used when there is no XDG_RUNTIME_DIR; the system temporary directory by default. */
  readonly tmpdir?: string;
}

export class ClaudeSettingsDirectoryError extends Schema.TaggedError<ClaudeSettingsDirectoryError>()(
  "ClaudeSettingsDirectoryError",
  { directory: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `Refusing Claude settings directory ${this.directory}: ${this.reason}.`;
  }
}

/** A per-user tmpfs when there is one, else a per-user folder in the temporary directory. */
export function privateClaudeSettingsDirectory(host: PrivateSettingsHost): string {
  const runtime = host.env.XDG_RUNTIME_DIR;
  if (runtime && NodePath.isAbsolute(runtime)) {
    return NodePath.join(runtime, "nuko-claude-settings");
  }
  return NodePath.join(
    host.tmpdir ?? NodeOS.tmpdir(),
    host.uid === undefined ? "nuko-claude-settings" : `nuko-claude-settings-${host.uid}`,
  );
}

function ensurePrivateDirectory(directory: string, host: PrivateSettingsHost) {
  try {
    NodeFS.mkdirSync(directory, { mode: 0o700 });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
  const stat = NodeFS.lstatSync(directory);
  if (!stat.isDirectory()) {
    throw new ClaudeSettingsDirectoryError({ directory, reason: "it is not a directory" });
  }
  // Windows has no POSIX owner or mode; its temporary directory is already per user.
  if (host.platform === "win32" || host.uid === undefined) return;
  if (stat.uid !== host.uid) {
    throw new ClaudeSettingsDirectoryError({ directory, reason: "another user owns it" });
  }
  if ((stat.mode & 0o777) !== 0o700) NodeFS.chmodSync(directory, 0o700);
}

/**
 * Writes settings to a file named by a hash of its content, through a temporary name and a
 * rename, so concurrent launches with the same settings share one complete file. Nothing is
 * deleted: a sweep could remove a file another launch just wrote. There is one file per
 * distinct settings, in a tmpfs or the system temporary directory.
 */
export function writePrivateClaudeSettingsFile(json: string, host: PrivateSettingsHost): string {
  const directory = privateClaudeSettingsDirectory(host);
  ensurePrivateDirectory(directory, host);
  const hash = NodeCrypto.createHash("sha256").update(json).digest("hex").slice(0, 32);
  const file = NodePath.join(directory, `settings-${hash}.json`);
  const temporary = NodePath.join(
    directory,
    `.settings-${NodeCrypto.randomBytes(8).toString("hex")}.tmp`,
  );
  const fd = NodeFS.openSync(temporary, "wx", 0o600);
  try {
    // The umask can strip the owner's read bit from the create mode.
    if (host.platform !== "win32") NodeFS.fchmodSync(fd, 0o600);
    NodeFS.writeFileSync(fd, json);
  } finally {
    NodeFS.closeSync(fd);
  }
  try {
    NodeFS.renameSync(temporary, file);
  } catch (cause) {
    NodeFS.rmSync(temporary, { force: true });
    // Windows cannot replace a file another CLI holds open; that file has the same content.
    if (!NodeFS.existsSync(file)) throw cause;
  }
  return file;
}

type JsonObject = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function inlineSettingsWithEnv(value: string): JsonObject | undefined {
  if (!value.trimStart().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isObject(parsed) || !isObject(parsed.env)) return undefined;
    return Object.keys(parsed.env).length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// `Read(/x)` and `Edit(/x)` anchor at the working directory in inline settings but at the
// file's own folder in a settings file; `//` is absolute in both.
const ANCHORED_PATH_RULE = /^(Read|Edit)\(\/(?!\/)/;

/** The cwd in rule form: Windows `C:\\x` is matched as `/c/x`. */
function ruleRoot(cwd: string, platform: NodeJS.Platform | undefined): string | undefined {
  // A Windows UNC path (`\\server\share` or `//server/share`) has no rule form. On Linux and
  // macOS a leading `//` is an ordinary absolute path.
  if (platform === "win32" && /^[\\/]{2}/.test(cwd)) return undefined;
  const drive = /^([A-Za-z]):[\\/]/.exec(cwd);
  const posix = drive ? `/${drive[1]!.toLowerCase()}/${cwd.slice(3).replaceAll("\\", "/")}` : cwd;
  if (!posix.startsWith("/")) return undefined;
  // Linux and macOS read a run of leading slashes as one; Claude Code sees the file at `/x`.
  return posix.replace(/^\/+/, "/").replace(/\/+$/, "");
}

export class ClaudeSettingsRuleError extends Schema.TaggedError<ClaudeSettingsRuleError>()(
  "ClaudeSettingsRuleError",
  { cwd: Schema.String, reason: Schema.Literals(["characters", "unc"]) },
) {
  override get message() {
    const advice =
      this.reason === "unc"
        ? "Use a mapped drive or local folder, or drop the Read(...) and Edit(...) rules."
        : "Run Claude from a folder without *, ? or \\.";
    return `Cannot keep Read(/...) or Edit(/...) rules for the working directory ${this.cwd}: a rule cannot express it. ${advice}`;
  }
}

function anchorPathRules(
  settings: JsonObject,
  cwd: string | undefined,
  platform: NodeJS.Platform | undefined,
): JsonObject {
  const permissions = settings.permissions;
  if (!isObject(permissions)) return settings;
  const lists = [permissions.allow, permissions.ask, permissions.deny];
  const needsAnchor = lists.some(
    (rules) =>
      Array.isArray(rules) &&
      rules.some((rule) => typeof rule === "string" && ANCHORED_PATH_RULE.test(rule)),
  );
  if (!needsAnchor) return settings;
  const root = cwd === undefined ? undefined : ruleRoot(cwd, platform);
  // No rule form (a UNC path), or characters Claude Code ignores escaped: a deny rule would
  // be dropped silently, so the launch stops instead.
  if (root === undefined) {
    throw new ClaudeSettingsRuleError({ cwd: cwd ?? "(unknown)", reason: "unc" });
  }
  if (/[*?\\]/.test(root)) {
    throw new ClaudeSettingsRuleError({ cwd: cwd ?? "(unknown)", reason: "characters" });
  }
  const literal = root.replace(/[[\]]/g, "\\$&");
  const anchored = (rules: unknown) =>
    Array.isArray(rules)
      ? rules.map((rule) =>
          typeof rule === "string"
            ? rule.replace(ANCHORED_PATH_RULE, (_, tool: string) => `${tool}(/${literal}/`)
            : rule,
        )
      : rules;
  return {
    ...settings,
    permissions: {
      ...permissions,
      ...("allow" in permissions ? { allow: anchored(permissions.allow) } : {}),
      ...("ask" in permissions ? { ask: anchored(permissions.ask) } : {}),
      ...("deny" in permissions ? { deny: anchored(permissions.deny) } : {}),
    },
  };
}

/**
 * Replaces each inline `--settings` JSON whose `env` has entries with a private file's path.
 * `/path` rules are made absolute against `cwd` (on `platform`), and a `cwd` no rule can express
 * throws ClaudeSettingsRuleError rather than drop the rule. Other arguments pass unchanged.
 */
export function privateClaudeSettingsArgs(
  args: ReadonlyArray<string>,
  write: (json: string) => string,
  cwd?: string,
  platform?: NodeJS.Platform,
): Array<string> {
  const out = [...args];
  const toFile = (settings: JsonObject) =>
    write(JSON.stringify(anchorPathRules(settings, cwd, platform)));
  for (let index = 0; index < out.length; index++) {
    const arg = out[index]!;
    if (arg === "--settings" && index + 1 < out.length) {
      const settings = inlineSettingsWithEnv(out[index + 1]!);
      if (settings !== undefined) out[index + 1] = toFile(settings);
      index++;
    } else if (arg.startsWith("--settings=")) {
      const settings = inlineSettingsWithEnv(arg.slice("--settings=".length));
      if (settings !== undefined) out[index] = `--settings=${toFile(settings)}`;
    }
  }
  return out;
}
