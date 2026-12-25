// oxlint-disable effecttsgo/node-builtin-import -- Bounded read-only head/tail reads, O_NOFOLLOW opens, and read-only node:sqlite for external session files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { RunId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { nukoAnswerTurnItemTypes, nukoRunAnswerText } from "../botChat/replyToSender.ts";
import { holdsSecret } from "../memory/secrets.ts";
import type { ExtraActivityCollector, ExtraActivityResult } from "./collector.ts";
import {
  isAutomatedActivity,
  maskActivityField,
  maskActivityText,
  sanitizePullRequestUrl,
} from "./masking.ts";
import type { UserActivityEntry } from "./types.ts";

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 64 * 1024;
const MAX_FILES_PER_SOURCE = 250;
const MAX_SCAN_PAGES = 10;
const MAX_RUN_ASSISTANT_ROWS = 60;
const MAX_TURN_ITEM_BYTES = 65_536;
const MAX_WAL_COPY_BYTES = 256 * 1024 * 1024;
const TITLE_MAX_CHARS = 200;
const PROJECT_MAX_CHARS = 120;
const MESSAGE_MAX_CHARS = 600;

const SKIPPED_CLAUDE_PROJECT_FRAGMENTS = [
  "-nuko-scratch-",
  "-t3-scratch-",
  "nuko-userdata",
  "t3-userdata",
] as const;

const CODEX_BOILERPLATE_PREFIXES = [
  "<environment_context",
  "<instructions",
  "# agents.md",
  "<permissions instructions",
  "<user_instructions",
  "<collaboration_mode",
] as const;

const CLAUDE_BOILERPLATE_TAG =
  /<(?:local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/(?:local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|ide_opened_file|ide_selection)>/giu;

const CLAUDE_NON_REQUEST_PREFIXES = [
  "<task-notification>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<bash-input>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "this session is being continued from a previous conversation",
] as const;

const CLAUDE_INTERRUPTED_PATTERN = /^\[Request interrupted by user(?: for tool use)?\]$/iu;

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeTurnItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

export interface ExternalSessionPaths {
  readonly codexSessionsDir: string | null;
  readonly claudeProjectsDir: string | null;
  readonly t3OfficialDbPath: string | null;
}

/** Optional DI override for tests or deployments that disable/relocate external session scanning. */
export class ExternalSessionConfig extends Context.Service<
  ExternalSessionConfig,
  { readonly paths: ExternalSessionPaths | null }
>()("t3/nuko/alreadyHandled/externalSessions/ExternalSessionConfig") {}

const canonicalPath = (targetPath: string): string => {
  try {
    return NodeFS.realpathSync(targetPath);
  } catch {
    return NodePath.resolve(targetPath);
  }
};

export const excludeStateDirFromExternalPaths = (
  paths: ExternalSessionPaths | null,
  stateDir: string | undefined,
): ExternalSessionPaths | null => {
  if (paths === null || paths.t3OfficialDbPath === null || stateDir === undefined) return paths;
  return canonicalPath(NodePath.dirname(paths.t3OfficialDbPath)) === canonicalPath(stateDir)
    ? { ...paths, t3OfficialDbPath: null }
    : paths;
};

export const defaultExternalSessionPaths = (
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = NodeOS.homedir(),
): ExternalSessionPaths | null => {
  if (env.NUKO_ALREADY_HANDLED_SCAN_EXTERNAL === "0") return null;
  const codexHome = env.CODEX_HOME?.trim() || NodePath.join(homeDir, ".codex");
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() || NodePath.join(homeDir, ".claude");
  return {
    codexSessionsDir: NodePath.join(codexHome, "sessions"),
    claudeProjectsDir: NodePath.join(claudeHome, "projects"),
    t3OfficialDbPath: NodePath.join(homeDir, ".t3", "userdata", "statev2.sqlite"),
  };
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const parseJsonLine = (line: string): Record<string, unknown> | null => {
  const trimmed = line.trim();
  if (trimmed === "" || !trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
};

const fallbackOpaqueId = (filePath: string): string =>
  NodeCrypto.createHash("sha256").update(filePath).digest("hex").slice(0, 16);

const projectNameFromCwd = (cwd: string | null): string => {
  if (cwd === null) return "";
  // Mask home path BEFORE taking basename so `/home/alice` or `/Users/alice` never exports `alice`.
  const maskedPath = maskActivityText(cwd.replace(/[/\\]+$/u, ""), 512);
  if (
    maskedPath === "" ||
    maskedPath === "~" ||
    maskedPath === "/" ||
    maskedPath === "[withheld: secret]"
  ) {
    return maskedPath === "~" ? "home" : "";
  }
  const base = NodePath.basename(maskedPath);
  return base === "~" ? "home" : maskActivityText(base, PROJECT_MAX_CHARS);
};

const titleFromPrompt = (firstUser: string, fallbackProject: string): string => {
  if (holdsSecret(firstUser)) return fallbackProject || "[withheld: secret]";
  const firstLine =
    firstUser
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line !== "") ?? fallbackProject;
  return maskActivityText(firstLine, TITLE_MAX_CHARS);
};

const isNonSymlinkDirectory = async (dirPath: string): Promise<boolean> => {
  try {
    const stat = await NodeFSP.lstat(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

const OPEN_NOFOLLOW_FLAGS =
  NodeFS.constants.O_RDONLY |
  (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

/**
 * Reads bounded head + tail slices of a regular non-symlink JSONL file without loading huge
 * transcripts into memory. Reads one byte before `tailOffset` so a tail aligned to a line start
 * never drops a complete JSON record.
 */
const readBoundedJsonlLines = async (
  filePath: string,
  canonicalRoot: string,
): Promise<{
  readonly headLines: ReadonlyArray<string>;
  readonly tailLines: ReadonlyArray<string>;
} | null> => {
  const handle = await NodeFSP.open(filePath, OPEN_NOFOLLOW_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    // Confirm the open fd's inode resolves inside the verified root (protects against swapped parent dirs).
    const resolved = await NodeFSP.realpath(filePath);
    const rootPrefix = canonicalRoot.endsWith(NodePath.sep)
      ? canonicalRoot
      : `${canonicalRoot}${NodePath.sep}`;
    if (!resolved.startsWith(rootPrefix)) return null;
    const resolvedStat = await NodeFSP.stat(resolved);
    if (resolvedStat.dev !== stat.dev || resolvedStat.ino !== stat.ino) return null;
    const size = stat.size;
    if (size <= 0) return { headLines: [], tailLines: [] };

    if (size <= HEAD_BYTES + TAIL_BYTES) {
      const buf = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buf, 0, size, 0);
      const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
      return { headLines: lines, tailLines: lines };
    }

    const headBuf = Buffer.allocUnsafe(HEAD_BYTES);
    const headRead = await handle.read(headBuf, 0, HEAD_BYTES, 0);
    const headRaw = headBuf.subarray(0, headRead.bytesRead).toString("utf8");
    const headParts = headRaw.split("\n");
    if (headRead.bytesRead === HEAD_BYTES) headParts.pop();

    const tailOffset = Math.max(1, size - TAIL_BYTES);
    const readFrom = tailOffset - 1;
    const tailLen = size - readFrom;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRead = await handle.read(tailBuf, 0, tailLen, readFrom);
    if (tailRead.bytesRead <= 1) return { headLines: headParts, tailLines: [] };

    const startsOnLineBoundary = tailBuf[0] === 0x0a;
    const tailRaw = tailBuf.subarray(1, tailRead.bytesRead).toString("utf8");
    const tailParts = tailRaw.split("\n");
    if (!startsOnLineBoundary) tailParts.shift();

    return { headLines: headParts, tailLines: tailParts };
  } finally {
    await handle.close();
  }
};

const extractContentText = (content: unknown, allowedTypes: ReadonlySet<string>): string => {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const item of content) {
    const rec = asRecord(item);
    const type = asString(rec.type);
    if (type !== null && !allowedTypes.has(type)) continue;
    const text = asString(rec.text);
    if (text !== null) parts.push(text);
  }
  return parts.join("\n").trim();
};

const isCodexBoilerplate = (text: string): boolean => {
  const lower = text.trim().toLowerCase();
  if (lower === "") return true;
  return CODEX_BOILERPLATE_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

const isAgentStartedCodex = (meta: Record<string, unknown>): boolean =>
  meta.source === "exec" || meta.originator === "T3 Code" || meta.originator === "codex_exec";

const isAgentStartedClaude = (entrypoint: unknown): boolean =>
  typeof entrypoint === "string" && (entrypoint === "t3-code" || entrypoint.startsWith("sdk-"));

const isCodexSubagentSource = (source: unknown): boolean => {
  if (typeof source === "string") return source.toLowerCase().includes("subagent");
  const rec = asRecord(source);
  return Object.keys(rec).some((key) => key.toLowerCase().includes("subagent"));
};

interface RecentFile {
  readonly path: string;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
}

/** Maintains a bounded top-N list of newest files while tracking whether any candidate overflowed. */
const makeBoundedRecentFiles = (cap: number) => {
  const items: Array<RecentFile> = [];
  let overflowed = false;
  let minIdx = -1;

  const recomputeMin = () => {
    minIdx = 0;
    for (let i = 1; i < items.length; i += 1) {
      if (items[i]!.mtimeMs < items[minIdx]!.mtimeMs) minIdx = i;
    }
  };

  return {
    add(file: RecentFile) {
      if (items.length < cap) {
        items.push(file);
        if (minIdx === -1 || file.mtimeMs < items[minIdx]!.mtimeMs) {
          minIdx = items.length - 1;
        }
        return;
      }
      overflowed = true;
      if (file.mtimeMs > items[minIdx]!.mtimeMs) {
        items[minIdx] = file;
        recomputeMin();
      }
    },
    finish(): { readonly files: ReadonlyArray<RecentFile>; readonly truncated: boolean } {
      return {
        files: items.toSorted((a, b) => b.mtimeMs - a.mtimeMs),
        truncated: overflowed,
      };
    },
  };
};

const listCodexSessionFiles = async (
  rootDir: string,
  sinceMs: number,
): Promise<{ readonly files: ReadonlyArray<RecentFile>; readonly truncated: boolean }> => {
  if (!(await isNonSymlinkDirectory(rootDir))) return { files: [], truncated: false };
  let years;
  try {
    years = await NodeFSP.readdir(rootDir, { withFileTypes: true });
  } catch {
    return { files: [], truncated: false };
  }
  // Walk all YYYY/MM/DD directories without pruning by folder date so older rollouts resumed today
  // (which append to the original creation-date file) are still discovered via `mtimeMs >= sinceMs`.
  const bounded = makeBoundedRecentFiles(MAX_FILES_PER_SOURCE);
  for (const year of years) {
    if (!year.isDirectory() || year.isSymbolicLink() || !/^\d{4}$/u.test(year.name)) continue;
    const yearPath = NodePath.join(rootDir, year.name);
    let months;
    try {
      months = await NodeFSP.readdir(yearPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const month of months) {
      if (!month.isDirectory() || month.isSymbolicLink() || !/^\d{2}$/u.test(month.name)) continue;
      const monthPath = NodePath.join(yearPath, month.name);
      let days;
      try {
        days = await NodeFSP.readdir(monthPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const day of days) {
        if (!day.isDirectory() || day.isSymbolicLink() || !/^\d{2}$/u.test(day.name)) continue;
        const dayPath = NodePath.join(monthPath, day.name);
        let files;
        try {
          files = await NodeFSP.readdir(dayPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const file of files) {
          if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith(".jsonl")) continue;
          const fullPath = NodePath.join(dayPath, file.name);
          try {
            const stat = await NodeFSP.lstat(fullPath);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs < sinceMs) continue;
            bounded.add({
              path: fullPath,
              mtimeMs: stat.mtimeMs,
              birthtimeMs: stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs,
            });
          } catch {
            continue;
          }
        }
      }
    }
  }
  return bounded.finish();
};

const CODEX_USER_TEXT_TYPES = new Set(["input_text", "text"]);
const CODEX_ASSISTANT_TEXT_TYPES = new Set(["output_text", "text"]);

const parseCodexSessionFile = async (
  file: RecentFile,
  canonicalRoot: string,
  machine: string,
  environmentId: string | null,
): Promise<UserActivityEntry | null> => {
  const read = await readBoundedJsonlLines(file.path, canonicalRoot);
  if (read === null) return null;
  const { headLines, tailLines } = read;
  let sessionId: string | null = null;
  let createdAt: string | null = null;
  let cwd: string | null = null;
  let branch: string | null = null;
  let model: string | null = null;
  let firstUser = "";
  let lastMsg = "";
  let sawHeadTaskStart = false;

  for (const line of headLines) {
    const rec = parseJsonLine(line);
    if (rec === null) continue;
    const type = asString(rec.type);
    const payload = asRecord(rec.payload);
    if (type === "session_meta") {
      if (isCodexSubagentSource(payload.source) || isAgentStartedCodex(payload)) return null;
      sessionId = asString(payload.id) ?? sessionId;
      createdAt = asString(payload.timestamp) ?? createdAt;
      cwd = asString(payload.cwd) ?? cwd;
      branch = asString(asRecord(payload.git).branch) ?? branch;
      model = asString(payload.model) ?? model;
    } else if (type === "turn_context") {
      model = asString(payload.model) ?? model;
      cwd = asString(payload.cwd) ?? cwd;
    } else if (type === "event_msg" && payload.type === "task_started") {
      sawHeadTaskStart = true;
    } else if (firstUser === "" && type === "event_msg" && payload.type === "user_message") {
      const text = asString(payload.message);
      if (text !== null && !isCodexBoilerplate(text)) firstUser = text;
    } else if (
      firstUser === "" &&
      type === "response_item" &&
      payload.type === "message" &&
      payload.role === "user"
    ) {
      const text = extractContentText(payload.content, CODEX_USER_TEXT_TYPES);
      if (text !== "" && !isCodexBoilerplate(text)) firstUser = text;
    }
  }

  let status = "completed";
  let seenLifecycle = false;
  for (let i = tailLines.length - 1; i >= 0; i -= 1) {
    const rec = parseJsonLine(tailLines[i]!);
    if (rec === null) continue;
    const type = asString(rec.type);
    const payload = asRecord(rec.payload);
    if (model === null && type === "turn_context") {
      model = asString(payload.model);
    }
    if (!seenLifecycle && type === "event_msg") {
      if (payload.type === "task_started") {
        status = "running";
        seenLifecycle = true;
        // Messages after an uncompleted task_started are in-flight progress, not a final answer.
        lastMsg = "";
      } else if (payload.type === "task_complete") {
        status = "completed";
        seenLifecycle = true;
      } else if (payload.type === "turn_aborted") {
        status = "stopped";
        seenLifecycle = true;
      }
    }
    if (
      lastMsg === "" &&
      status !== "running" &&
      type === "event_msg" &&
      payload.type === "agent_message"
    ) {
      const text = asString(payload.message);
      if (text !== null) lastMsg = text;
    } else if (
      lastMsg === "" &&
      status !== "running" &&
      type === "response_item" &&
      payload.type === "message" &&
      payload.role === "assistant"
    ) {
      const text = extractContentText(payload.content, CODEX_ASSISTANT_TEXT_TYPES);
      if (text !== "") lastMsg = text;
    }
    if (seenLifecycle && (status === "running" || lastMsg !== "") && model !== null) break;
  }
  // If task_started appeared in head and >64 KiB of tool output pushed it out of the tail without
  // any task_complete / turn_aborted marker, the turn is still in progress.
  if (!seenLifecycle && sawHeadTaskStart) {
    status = "running";
    lastMsg = "";
  }

  if (firstUser === "") return null;
  const project = projectNameFromCwd(cwd);
  const rawTitle = firstUser.split(/\r?\n/u).find((line) => line.trim() !== "") ?? project;
  if (isAutomatedActivity(rawTitle, firstUser)) return null;

  const idSuffix = sessionId ?? fallbackOpaqueId(file.path);
  const updatedIso = DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(file.mtimeMs)));
  const createdIso =
    createdAt !== null && Number.isFinite(Date.parse(createdAt))
      ? DateTime.formatIso(DateTime.makeUnsafe(Date.parse(createdAt)))
      : DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(file.birthtimeMs)));

  return {
    id: `codex:${idSuffix}`,
    source: "codex_session",
    machine,
    environmentId,
    link: null,
    title: titleFromPrompt(firstUser, project),
    project,
    branch: maskActivityField(branch, 120),
    pullRequests: [],
    model: maskActivityField(model, 120),
    status,
    settled: false,
    createdAt: createdIso,
    updatedAt: updatedIso,
    firstUser: maskActivityText(firstUser, MESSAGE_MAX_CHARS),
    lastMsg: maskActivityText(lastMsg, MESSAGE_MAX_CHARS),
  };
};

const listClaudeSessionFiles = async (
  rootDir: string,
  sinceMs: number,
): Promise<{ readonly files: ReadonlyArray<RecentFile>; readonly truncated: boolean }> => {
  if (!(await isNonSymlinkDirectory(rootDir))) return { files: [], truncated: false };
  let projectDirs;
  try {
    projectDirs = await NodeFSP.readdir(rootDir, { withFileTypes: true });
  } catch {
    return { files: [], truncated: false };
  }
  const bounded = makeBoundedRecentFiles(MAX_FILES_PER_SOURCE);
  for (const dir of projectDirs) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const lowerDir = dir.name.toLowerCase();
    if (SKIPPED_CLAUDE_PROJECT_FRAGMENTS.some((frag) => lowerDir.includes(frag))) continue;
    const dirPath = NodePath.join(rootDir, dir.name);
    let files;
    try {
      files = await NodeFSP.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith(".jsonl")) continue;
      if (file.name.startsWith("agent-")) continue;
      const fullPath = NodePath.join(dirPath, file.name);
      try {
        const stat = await NodeFSP.lstat(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs < sinceMs) continue;
        bounded.add({
          path: fullPath,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs,
        });
      } catch {
        continue;
      }
    }
  }
  return bounded.finish();
};

const CLAUDE_TEXT_TYPES = new Set(["text"]);

const cleanClaudeUserText = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  const lower = trimmed.toLowerCase();
  if (CLAUDE_NON_REQUEST_PREFIXES.some((prefix) => lower.startsWith(prefix))) return "";
  if (CLAUDE_INTERRUPTED_PATTERN.test(trimmed)) return "";
  return trimmed.replace(CLAUDE_BOILERPLATE_TAG, " ").replace(/\s+/gu, " ").trim();
};

const parseClaudeSessionFile = async (
  file: RecentFile,
  canonicalRoot: string,
  machine: string,
  environmentId: string | null,
): Promise<UserActivityEntry | null> => {
  const read = await readBoundedJsonlLines(file.path, canonicalRoot);
  if (read === null) return null;
  const { headLines, tailLines } = read;
  let sessionId: string | null = null;
  let createdAt: string | null = null;
  let cwd: string | null = null;
  let branch: string | null = null;
  let model: string | null = null;
  let firstUser = "";
  let lastMsg = "";

  for (const line of headLines) {
    const rec = parseJsonLine(line);
    if (rec === null) continue;
    if (rec.isSidechain === true || isAgentStartedClaude(rec.entrypoint)) return null;
    sessionId = asString(rec.sessionId) ?? sessionId;
    cwd = asString(rec.cwd) ?? cwd;
    branch = asString(rec.gitBranch) ?? branch;
    if (createdAt === null) createdAt = asString(rec.timestamp);

    if (
      firstUser === "" &&
      rec.type === "user" &&
      rec.isMeta !== true &&
      rec.isCompactSummary !== true
    ) {
      const msg = asRecord(rec.message);
      const raw = extractContentText(msg.content, CLAUDE_TEXT_TYPES);
      const cleaned = cleanClaudeUserText(raw);
      if (cleaned !== "") firstUser = cleaned;
    } else if (model === null && rec.type === "assistant") {
      model = asString(asRecord(rec.message).model);
    }
  }

  for (let i = tailLines.length - 1; i >= 0; i -= 1) {
    const rec = parseJsonLine(tailLines[i]!);
    if (rec === null || rec.isSidechain === true) continue;
    if (rec.type === "assistant") {
      const msg = asRecord(rec.message);
      model = asString(msg.model) ?? model;
      const text = extractContentText(msg.content, CLAUDE_TEXT_TYPES);
      if (text !== "") {
        lastMsg = text;
        break;
      }
    }
  }

  if (firstUser === "") return null;
  const project = projectNameFromCwd(cwd);
  const rawTitle = firstUser.split(/\r?\n/u).find((line) => line.trim() !== "") ?? project;
  if (isAutomatedActivity(rawTitle, firstUser)) return null;

  const idSuffix = sessionId ?? fallbackOpaqueId(file.path);
  const updatedIso = DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(file.mtimeMs)));
  const createdIso =
    createdAt !== null && Number.isFinite(Date.parse(createdAt))
      ? DateTime.formatIso(DateTime.makeUnsafe(Date.parse(createdAt)))
      : DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(file.birthtimeMs)));

  return {
    id: `claude:${idSuffix}`,
    source: "claude_session",
    machine,
    environmentId,
    link: null,
    title: titleFromPrompt(firstUser, project),
    project,
    branch: maskActivityField(branch, 120),
    pullRequests: [],
    model: maskActivityField(model, 120),
    status: "completed",
    settled: false,
    createdAt: createdIso,
    updatedAt: updatedIso,
    firstUser: maskActivityText(firstUser, MESSAGE_MAX_CHARS),
    lastMsg: maskActivityText(lastMsg, MESSAGE_MAX_CHARS),
  };
};

interface OfficialThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly payload_json: string;
  readonly project_title: string | null;
}

const toImmutableReadOnlySqliteUri = (absolutePath: string): string => {
  const normalized = absolutePath.replace(/\\/gu, "/").replace(/\?/gu, "%3F").replace(/#/gu, "%23");
  const prefix = normalized.startsWith("/") ? "file://" : "file:///";
  return `${prefix}${encodeURI(normalized)}?mode=ro&immutable=1`;
};

const scanT3OfficialDatabase = async (
  dbPath: string,
  input: {
    readonly machine: string;
    readonly environmentId: string | null;
    readonly sinceIso: string;
    readonly limit: number;
  },
): Promise<ExtraActivityResult> => {
  try {
    const parentStat = await NodeFSP.lstat(NodePath.dirname(dbPath));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      return { entries: [], truncated: false };
    }
    const stat = await NodeFSP.lstat(dbPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { entries: [], truncated: false };
    }
  } catch {
    return { entries: [], truncated: false };
  }

  let db: NodeSqlite.DatabaseSync | undefined;
  let tempSnapshotDir: string | undefined;
  try {
    // Never mutate anything inside ~/.t3/userdata (not even WAL -shm read marks):
    // - No -wal and no -shm: open with immutable=1 (zero writes, zero copy).
    // - Either -wal or -shm exists: snapshot DB (+ -wal if present) to a private temp dir and read there.
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    const hasWal = NodeFS.existsSync(walPath);
    const hasShm = NodeFS.existsSync(shmPath);
    let openTarget: string;
    if (!hasWal && !hasShm) {
      openTarget = toImmutableReadOnlySqliteUri(NodePath.resolve(dbPath));
    } else {
      tempSnapshotDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-t3-ro-"));
      const tempDbPath = NodePath.join(tempSnapshotDir, "statev2.sqlite");
      let consistent = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const dbBefore = await NodeFSP.lstat(dbPath);
        let walBefore: NodeFS.Stats | null = null;
        if (NodeFS.existsSync(walPath)) {
          const stat = await NodeFSP.lstat(walPath);
          if (!stat.isFile() || stat.isSymbolicLink()) {
            return { entries: [], truncated: true };
          }
          walBefore = stat;
        }
        if (dbBefore.size + (walBefore?.size ?? 0) > MAX_WAL_COPY_BYTES) {
          return { entries: [], truncated: true };
        }
        try {
          await NodeFSP.copyFile(dbPath, tempDbPath);
          if (walBefore !== null) {
            await NodeFSP.copyFile(walPath, `${tempDbPath}-wal`);
          } else {
            await NodeFSP.rm(`${tempDbPath}-wal`, { force: true });
          }
        } catch {
          // Writer closed and removed -wal mid-copy; retry next attempt (or return truncated).
          continue;
        }
        const dbAfter = await NodeFSP.lstat(dbPath);
        const walAfterExists = NodeFS.existsSync(walPath);
        const walAfter = walAfterExists ? await NodeFSP.lstat(walPath) : null;
        const dbUnchanged = dbAfter.size === dbBefore.size && dbAfter.mtimeMs === dbBefore.mtimeMs;
        const walUnchanged =
          (walBefore === null && walAfter === null) ||
          (walBefore !== null &&
            walAfter !== null &&
            walAfter.size === walBefore.size &&
            walAfter.mtimeMs === walBefore.mtimeMs);
        if (dbUnchanged && walUnchanged) {
          consistent = true;
          break;
        }
      }
      if (!consistent) {
        return { entries: [], truncated: true };
      }
      openTarget = tempDbPath;
    }
    db = new NodeSqlite.DatabaseSync(openTarget, { readOnly: true });
    db.exec("PRAGMA query_only = ON");

    const tableRows = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
          'orchestration_v2_projection_threads',
          'orchestration_v2_projection_messages',
          'orchestration_v2_projection_runs',
          'orchestration_v2_projection_turn_items',
          'projection_projects'
        )`,
      )
      .all() as unknown as ReadonlyArray<{ readonly name: string }>;
    const tables = new Set(tableRows.map((row) => row.name));
    if (
      !tables.has("orchestration_v2_projection_threads") ||
      !tables.has("orchestration_v2_projection_messages")
    ) {
      return { entries: [], truncated: false };
    }

    const hasProjects = tables.has("projection_projects");
    const hasRuns = tables.has("orchestration_v2_projection_runs");
    const hasTurnItems = tables.has("orchestration_v2_projection_turn_items");

    const pageSize = Math.min(200, Math.max(40, input.limit + 1));
    const selectStmt = db.prepare(
      hasProjects
        ? `SELECT t.thread_id, t.title, t.created_at, t.updated_at, t.payload_json, p.title AS project_title
           FROM orchestration_v2_projection_threads t
           LEFT JOIN projection_projects p ON p.project_id = t.project_id
           WHERE t.deleted_at IS NULL
             AND t.updated_at >= ?
             AND json_extract(t.payload_json, '$.createdBy') = 'user'
             AND COALESCE(json_extract(t.payload_json, '$.botConfig.enabled'), 0) != 1
             AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
             AND json_extract(t.payload_json, '$.groupedUnderThreadId') IS NULL
             AND (
               json_extract(t.payload_json, '$.linkOrigin.nukoBotThreadId') IS NULL
               OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'fork'
             )
             AND (? IS NULL OR t.updated_at < ? OR (t.updated_at = ? AND t.thread_id < ?))
           ORDER BY t.updated_at DESC, t.thread_id DESC
           LIMIT ?`
        : `SELECT t.thread_id, t.title, t.created_at, t.updated_at, t.payload_json, NULL AS project_title
           FROM orchestration_v2_projection_threads t
           WHERE t.deleted_at IS NULL
             AND t.updated_at >= ?
             AND json_extract(t.payload_json, '$.createdBy') = 'user'
             AND COALESCE(json_extract(t.payload_json, '$.botConfig.enabled'), 0) != 1
             AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
             AND json_extract(t.payload_json, '$.groupedUnderThreadId') IS NULL
             AND (
               json_extract(t.payload_json, '$.linkOrigin.nukoBotThreadId') IS NULL
               OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'fork'
             )
             AND (? IS NULL OR t.updated_at < ? OR (t.updated_at = ? AND t.thread_id < ?))
           ORDER BY t.updated_at DESC, t.thread_id DESC
           LIMIT ?`,
    );

    const firstUserStmt = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = ? AND role = 'user'
       ORDER BY created_at ASC, message_id ASC
       LIMIT 1`,
    );
    const latestRunStmt = hasRuns
      ? db.prepare(
          `SELECT run_id, status FROM orchestration_v2_projection_runs
           WHERE thread_id = ?
           ORDER BY ordinal DESC
           LIMIT 1`,
        )
      : null;
    // Keep only the newest MAX_RUN_ASSISTANT_ROWS assistant messages in chronological order so a long
    // run never stalls the event loop or spikes memory.
    const runAssistantsStmt = hasRuns
      ? db.prepare(
          `SELECT payload_json FROM (
             SELECT payload_json, created_at, message_id
             FROM orchestration_v2_projection_messages
             WHERE thread_id = ? AND role = 'assistant'
               AND json_extract(payload_json, '$.runId') = ?
             ORDER BY created_at DESC, message_id DESC
             LIMIT ${MAX_RUN_ASSISTANT_ROWS}
           ) ORDER BY created_at ASC, message_id ASC`,
        )
      : null;
    const lastAssistantFallbackStmt = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = ? AND role = 'assistant'
       ORDER BY created_at DESC, message_id DESC
       LIMIT 1`,
    );
    const answerTypeList = [...nukoAnswerTurnItemTypes];
    const answerTypePlaceholders = answerTypeList.map(() => "?").join(", ");
    // Keep up to MAX_RUN_ASSISTANT_ROWS newest assistant_message items (for phase labels) plus the
    // single newest tool-call item, so large tool bursts never displace late phase metadata.
    const runItemsStmt =
      hasTurnItems && answerTypeList.length > 0
        ? db.prepare(
            `SELECT payload_json FROM (
               SELECT payload_json, type,
                 ROW_NUMBER() OVER (PARTITION BY type = 'assistant_message' ORDER BY ordinal DESC) AS rn
               FROM orchestration_v2_projection_turn_items
               WHERE run_id = ?
                 AND type IN (${answerTypePlaceholders})
                 AND length(payload_json) <= ${MAX_TURN_ITEM_BYTES}
             ) WHERE (type = 'assistant_message' AND rn <= ${MAX_RUN_ASSISTANT_ROWS})
                OR (type <> 'assistant_message' AND rn = 1)`,
          )
        : null;

    const entries: Array<UserActivityEntry> = [];
    let cursorUpdatedAt: string | null = null;
    let cursorThreadId: string | null = null;
    let truncated = false;

    for (let page = 0; page < MAX_SCAN_PAGES && entries.length < input.limit; page += 1) {
      const batch = selectStmt.all(
        input.sinceIso,
        cursorUpdatedAt,
        cursorUpdatedAt,
        cursorUpdatedAt,
        cursorThreadId,
        pageSize,
      ) as unknown as ReadonlyArray<OfficialThreadRow>;
      if (batch.length === 0) break;
      const last = batch.at(-1)!;
      cursorUpdatedAt = last.updated_at;
      cursorThreadId = last.thread_id;

      for (const row of batch) {
        if (entries.length >= input.limit) {
          truncated = true;
          break;
        }
        const firstRow = firstUserStmt.get(row.thread_id) as
          | { readonly payload_json: string }
          | undefined;
        const firstPayload = firstRow ? (parseJsonLine(firstRow.payload_json) ?? {}) : {};
        if (asString(firstPayload.scheduledTaskId) !== null) continue;
        const decodedFirst = firstRow ? decodeMessage(firstRow.payload_json) : Option.none();
        const rawFirstUser = Option.isSome(decodedFirst)
          ? decodedFirst.value.text
          : (asString(firstPayload.text) ?? "");
        if (isAutomatedActivity(row.title, rawFirstUser)) continue;

        let rawLastMsg = "";
        let status = "idle";
        if (latestRunStmt !== null && runAssistantsStmt !== null) {
          const latestRun = latestRunStmt.get(row.thread_id) as
            | { readonly run_id: string; readonly status: string }
            | undefined;
          if (latestRun !== undefined) {
            status = latestRun.status;
            const assistantRows = runAssistantsStmt.all(
              row.thread_id,
              latestRun.run_id,
            ) as unknown as ReadonlyArray<{ readonly payload_json: string }>;
            const assistants = assistantRows
              .map((item) => decodeMessage(item.payload_json))
              .filter(Option.isSome)
              .map((opt) => opt.value);
            if (assistants.length > 0) {
              const itemRows =
                runItemsStmt === null
                  ? []
                  : (runItemsStmt.all(
                      latestRun.run_id,
                      ...answerTypeList,
                    ) as unknown as ReadonlyArray<{
                      readonly payload_json: string;
                    }>);
              const turnItems = itemRows
                .map((item) => decodeTurnItem(item.payload_json))
                .filter(Option.isSome)
                .map((opt) => opt.value);
              rawLastMsg =
                nukoRunAnswerText(RunId.make(latestRun.run_id), assistants, turnItems) ?? "";
            } else if (assistantRows.length > 0) {
              // Official T3 schemas can differ slightly from Nuko's message schema; fall back to raw text.
              rawLastMsg = asString(parseJsonLine(assistantRows.at(-1)!.payload_json)?.text) ?? "";
            }
          }
        } else {
          const lastAsst = lastAssistantFallbackStmt.get(row.thread_id) as
            | { readonly payload_json: string }
            | undefined;
          if (lastAsst !== undefined) {
            const decoded = decodeMessage(lastAsst.payload_json);
            rawLastMsg = Option.isSome(decoded)
              ? decoded.value.text
              : (asString(parseJsonLine(lastAsst.payload_json)?.text) ?? "");
          }
        }

        const payload = parseJsonLine(row.payload_json) ?? {};
        const modelSelection = asRecord(payload.modelSelection);
        const pullRequests: Array<string> = [];
        if (Array.isArray(payload.pullRequests)) {
          for (const pr of payload.pullRequests) {
            const link = asRecord(pr);
            if (link.source === "stack-dismissed") continue;
            const url = sanitizePullRequestUrl(asString(link.url));
            if (url === null) continue;
            const prState = asString(asRecord(link.snapshot).state) ?? "unknown";
            pullRequests.push(`${url} (${prState})`);
          }
        }

        entries.push({
          id: `t3:${row.thread_id}`,
          source: "t3_official",
          machine: input.machine,
          environmentId: input.environmentId,
          link: null,
          title: maskActivityText(row.title, TITLE_MAX_CHARS),
          project: maskActivityText(row.project_title ?? "", PROJECT_MAX_CHARS),
          branch: maskActivityField(asString(payload.branch), 120),
          pullRequests,
          model: maskActivityField(asString(modelSelection.model), 120),
          status,
          settled: asString(payload.settledOverride) === "settled",
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          firstUser: maskActivityText(rawFirstUser, MESSAGE_MAX_CHARS),
          lastMsg: maskActivityText(rawLastMsg, MESSAGE_MAX_CHARS),
        });
      }

      if (truncated || batch.length < pageSize) break;
      if (page === MAX_SCAN_PAGES - 1) {
        truncated = true;
      }
    }

    return { entries, truncated };
  } catch {
    return { entries: [], truncated: false };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
    if (tempSnapshotDir !== undefined) {
      try {
        await NodeFSP.rm(tempSnapshotDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure on temp snapshot directory.
      }
    }
  }
};

/**
 * Builds read-only `ExtraActivityCollector` callbacks for standalone Codex CLI sessions,
 * standalone Claude Code sessions, and official T3 desktop SQLite state on this machine.
 * Every field is masked on the source host before leaving this machine.
 */
export const makeExternalSessionCollectors = (
  paths: ExternalSessionPaths | null,
): ReadonlyArray<ExtraActivityCollector> => {
  if (paths === null) return [];
  const collectors: Array<ExtraActivityCollector> = [];

  if (paths.codexSessionsDir !== null) {
    const codexDir = paths.codexSessionsDir;
    collectors.push(({ machine, environmentId, sinceIso, limit }) =>
      Effect.promise(async (): Promise<ExtraActivityResult> => {
        try {
          const sinceMs = Date.parse(sinceIso);
          if (!Number.isFinite(sinceMs)) return { entries: [], truncated: false };
          const canonicalRoot = canonicalPath(codexDir);
          const { files, truncated: filesTruncated } = await listCodexSessionFiles(
            codexDir,
            sinceMs,
          );
          const entries: Array<UserActivityEntry> = [];
          let hitLimit = false;
          for (const file of files) {
            if (entries.length >= limit) {
              hitLimit = true;
              break;
            }
            try {
              const entry = await parseCodexSessionFile(
                file,
                canonicalRoot,
                machine,
                environmentId,
              );
              if (entry !== null) entries.push(entry);
            } catch {
              continue;
            }
          }
          return { entries, truncated: filesTruncated || hitLimit };
        } catch {
          return { entries: [], truncated: false };
        }
      }),
    );
  }

  if (paths.claudeProjectsDir !== null) {
    const claudeDir = paths.claudeProjectsDir;
    collectors.push(({ machine, environmentId, sinceIso, limit }) =>
      Effect.promise(async (): Promise<ExtraActivityResult> => {
        try {
          const sinceMs = Date.parse(sinceIso);
          if (!Number.isFinite(sinceMs)) return { entries: [], truncated: false };
          const canonicalRoot = canonicalPath(claudeDir);
          const { files, truncated: filesTruncated } = await listClaudeSessionFiles(
            claudeDir,
            sinceMs,
          );
          const entries: Array<UserActivityEntry> = [];
          let hitLimit = false;
          for (const file of files) {
            if (entries.length >= limit) {
              hitLimit = true;
              break;
            }
            try {
              const entry = await parseClaudeSessionFile(
                file,
                canonicalRoot,
                machine,
                environmentId,
              );
              if (entry !== null) entries.push(entry);
            } catch {
              continue;
            }
          }
          return { entries, truncated: filesTruncated || hitLimit };
        } catch {
          return { entries: [], truncated: false };
        }
      }),
    );
  }

  if (paths.t3OfficialDbPath !== null) {
    const dbPath = paths.t3OfficialDbPath;
    collectors.push(({ machine, environmentId, sinceIso, limit }) =>
      Effect.promise(async (): Promise<ExtraActivityResult> => {
        try {
          return await scanT3OfficialDatabase(dbPath, { machine, environmentId, sinceIso, limit });
        } catch {
          return { entries: [], truncated: false };
        }
      }),
    );
  }

  return collectors;
};
