import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { dynamicToolSurface } from "../toolActivity.ts";
import { resolveT3McpToolId } from "../t3McpToolPresentation.ts";

/** Icon categories shown beside a Bot's short status phrase. */
export type NukoBotStatusIcon =
  | "mail"
  | "pr"
  | "browser"
  | "computer"
  | "memory"
  | "routine"
  | "message"
  | "delegate"
  | "file"
  | "search"
  | "tool"
  | "waiting";

export interface NukoBotToolStatus {
  readonly phrase: string;
  readonly icon: NukoBotStatusIcon;
  /** Raw tool identifier kept behind hover or expand, never secrets or arguments. */
  readonly rawTool?: string;
}

export interface NukoBotToolStatusInput {
  readonly itemType?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly input?: unknown;
  readonly toolSurface?: "browser" | "computer" | null | undefined;
  readonly toolSourceKind?: "browser" | "computer" | "integration" | null | undefined;
  readonly toolTitle?: string | null | undefined;
}

const SECRET_RE =
  /(?:sk_|pk_|rk_|ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{12}|ibk_|pm_|eyJ[A-Za-z0-9_-]{10,}|-----BEGIN|op:\/\/|\bbearer\s|\bbasic\s)/iu;

const HEX_OR_UUID_RE =
  /^(?:[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const LONG_TOKEN_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9_-]{20,}$/u;
const SAFE_IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/u;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeRawTool(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\s+/gu, " ").trim();
  if (!cleaned || cleaned.length > 80) return undefined;
  if (SECRET_RE.test(cleaned)) return undefined;
  return cleaned;
}

/** Validates a short human subject (Bot name, group name) so secrets or bodies never leak. */
function safeShortName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (/[\r\n\t]/u.test(value)) return undefined;
  const cleaned = value.trim().replace(/^@+/u, "").replace(/\s+/gu, " ").trim();
  if (!cleaned || cleaned.length > 32) return undefined;
  if (/[?&=<>`]|@|:\/\//u.test(cleaned)) return undefined;
  if (SECRET_RE.test(cleaned) || HEX_OR_UUID_RE.test(cleaned) || LONG_TOKEN_RE.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function safePositiveInt(value: unknown): number | undefined {
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 9_999_999
  ) {
    return value;
  }
  if (typeof value === "string" && /^\d{1,7}$/u.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return undefined;
}

function extractPrNumber(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const direct =
    safePositiveInt(input.number) ??
    safePositiveInt(input.pullRequestNumber) ??
    safePositiveInt(input.prNumber);
  if (direct !== undefined) return String(direct);
  for (const key of ["url", "pullRequestUrl", "prUrl"] as const) {
    const raw = input[key];
    if (typeof raw !== "string") continue;
    const match = /\/(?:pull|pulls|merge_requests)\/(\d{1,7})(?:[/?#]|$)/iu.exec(raw);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function extractIssueNumber(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const direct = safePositiveInt(input.number) ?? safePositiveInt(input.issueNumber);
  if (direct !== undefined) return String(direct);
  const raw = input.url;
  if (typeof raw === "string") {
    const match = /\/issues\/(\d{1,7})(?:[/?#]|$)/iu.exec(raw);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** Extracts only a public hostname (no path, query, credentials, or localhost/IP literals). */
function extractSafeSite(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const target = asRecord(input.target);
  const candidates = [input.url, input.pageUrl, target?.url];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(/^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");
      if (!host || host.length > 48 || !host.includes(".")) continue;
      if (
        host === "localhost" ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        /^\d+(?:\.\d+){3}$/u.test(host) ||
        host.includes(":")
      ) {
        continue;
      }
      if (!/^[a-z0-9.-]+$/u.test(host)) continue;
      return host;
    } catch {
      continue;
    }
  }
  return undefined;
}

interface ParsedToolName {
  readonly server: string | undefined;
  readonly tool: string;
}

const T3_OR_NUKO_SERVER_RE = /^(?:t3[-_]?code(?:[-_]?direct)?|t3code|nuko(?:[-_][a-z0-9_-]+)?)$/iu;

function parseToolName(raw: string): ParsedToolName {
  const cleaned = raw.replace(/\s+(?:complete|completed)\s*$/iu, "").trim();
  const mcp = /^mcp__(?<server>[^_].*?)__(?<tool>.+)$/iu.exec(cleaned);
  if (mcp?.groups?.server && mcp.groups.tool) {
    return { server: mcp.groups.server.toLowerCase(), tool: mcp.groups.tool };
  }
  const ns = /^(?<server>[a-z0-9][a-z0-9_-]{0,47})(?:[.:/]|\s*·\s*)(?<tool>[a-z0-9_.-]+)$/iu.exec(
    cleaned,
  );
  if (ns?.groups?.server && ns.groups.tool) {
    // Keep file-like tool names such as cua_repl.js intact.
    if (ns.groups.tool === "js" || ns.groups.tool === "ts" || ns.groups.tool === "py") {
      return { server: undefined, tool: cleaned };
    }
    return { server: ns.groups.server.toLowerCase(), tool: ns.groups.tool };
  }
  return { server: undefined, tool: cleaned };
}

function splitSimpleTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const match of command.matchAll(/[^\s"']+/gu)) {
    tokens.push(match[0]);
    if (tokens.length >= 6) break;
  }
  return tokens;
}

function isBehestOrMailServer(server: string | undefined): boolean {
  if (!server) return false;
  return (
    server === "behest" ||
    server === "behest-reader" ||
    server.startsWith("behest-") ||
    server.startsWith("behest_") ||
    server === "mail" ||
    server === "gmail" ||
    server === "postmaster"
  );
}

function isBrowserServer(server: string | undefined): boolean {
  if (!server) return false;
  return (
    server === "chrome-devtools" ||
    server === "playwright" ||
    server === "browser" ||
    server === "agent-browser" ||
    server === "firecrawl" ||
    server.includes("browser") ||
    server.includes("chrome")
  );
}

function isComputerServer(server: string | undefined): boolean {
  if (!server) return false;
  return (
    server.includes("computer") ||
    server.includes("desktop") ||
    server === "sky" ||
    server === "macos-use" ||
    server === "cua" ||
    server === "cua-driver" ||
    server === "cua_driver" ||
    server.startsWith("cua-") ||
    server.startsWith("cua_")
  );
}

function behestStatus(
  tool: string,
  input: Record<string, unknown> | undefined,
  resolve: M,
): { readonly phrase: string; readonly icon: NukoBotStatusIcon } {
  const lowerTool = tool.toLowerCase();
  if (/postmaster$/u.test(lowerTool)) {
    const rawArgs = Array.isArray(input?.args)
      ? input.args.filter((part): part is string => typeof part === "string").slice(0, 6)
      : typeof input?.command === "string"
        ? splitSimpleTokens(input.command)
        : [];
    const args = rawArgs[0]?.toLowerCase() === "behest" ? rawArgs.slice(1) : rawArgs;
    const first = args[0]?.toLowerCase() ?? "";
    const second = args[1]?.toLowerCase() ?? "";
    if (first === "draft") {
      if (second === "send") {
        return { phrase: resolve(msg("Sending mail")), icon: "mail" };
      }
      return { phrase: resolve(msg("Drafting a reply")), icon: "mail" };
    }
    if (first === "send" || first === "reply" || second === "send" || second === "reply") {
      return { phrase: resolve(msg("Sending mail")), icon: "mail" };
    }
    if (first === "search" || second === "search") {
      return { phrase: resolve(msg("Searching mail")), icon: "mail" };
    }
    if (first === "read" || second === "read" || second === "get" || second === "show") {
      return { phrase: resolve(msg("Reading mail")), icon: "mail" };
    }
    return { phrase: resolve(msg("Checking mail")), icon: "mail" };
  }
  if (/draft/u.test(lowerTool)) {
    return { phrase: resolve(msg("Drafting a reply")), icon: "mail" };
  }
  if (/send|reply/u.test(lowerTool)) {
    return { phrase: resolve(msg("Sending mail")), icon: "mail" };
  }
  if (/search|find|query/u.test(lowerTool)) {
    return { phrase: resolve(msg("Searching mail")), icon: "mail" };
  }
  if (/read|get|fetch|open/u.test(lowerTool)) {
    return { phrase: resolve(msg("Reading mail")), icon: "mail" };
  }
  return { phrase: resolve(msg("Checking mail")), icon: "mail" };
}

const KNOWN_MCP_SERVERS: Readonly<Record<string, string>> = {
  github: "GitHub",
  linear: "Linear",
  slack: "Slack",
  notion: "Notion",
  figma: "Figma",
  stripe: "Stripe",
  sentry: "Sentry",
  vercel: "Vercel",
  supabase: "Supabase",
  cloudflare: "Cloudflare",
  calendar: "Calendar",
  "google-calendar": "Calendar",
  gmail: "Gmail",
  firecrawl: "Firecrawl",
  resend: "Resend",
  elevenlabs: "ElevenLabs",
  openaideveloperdocs: "OpenAI docs",
};

function allowlistedServerName(server: string): string | undefined {
  const lower = server.toLowerCase();
  return Object.hasOwn(KNOWN_MCP_SERVERS, lower) ? KNOWN_MCP_SERVERS[lower] : undefined;
}

function friendlyServerName(server: string): string | undefined {
  const known = allowlistedServerName(server);
  if (known !== undefined) return known;
  if (
    !SAFE_IDENT_RE.test(server) ||
    SECRET_RE.test(server) ||
    HEX_OR_UUID_RE.test(server) ||
    LONG_TOKEN_RE.test(server)
  ) {
    return undefined;
  }
  const words = server
    .split(/[-_.]+/u)
    .filter((word) => word.length > 0 && !/^\d+$/u.test(word))
    .slice(0, 3)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
  const label = words.join(" ");
  return label.length >= 2 && label.length <= 28 ? label : undefined;
}

function mapKnownTool(
  tool: string,
  input: Record<string, unknown> | undefined,
  resolve: M,
): { readonly phrase: string; readonly icon: NukoBotStatusIcon } | null {
  const lower = tool.toLowerCase();
  const pr = extractPrNumber(input);
  const issue = extractIssueNumber(input);
  const site = extractSafeSite(input);

  // Pull requests & CI
  switch (lower) {
    case "pull_request_read":
      return {
        phrase: pr ? resolve(msg`Reading PR #${{ number: pr }}`) : resolve(msg("Reading a PR")),
        icon: "pr",
      };
    case "pull_request_review":
      return {
        phrase: pr ? resolve(msg`Reviewing PR #${{ number: pr }}`) : resolve(msg("Reviewing a PR")),
        icon: "pr",
      };
    case "pull_request_respond":
      return {
        phrase: pr
          ? resolve(msg`Replying on PR #${{ number: pr }}`)
          : resolve(msg("Replying on a PR")),
        icon: "pr",
      };
    case "pull_request_merge":
      return {
        phrase: pr ? resolve(msg`Merging PR #${{ number: pr }}`) : resolve(msg("Merging a PR")),
        icon: "pr",
      };
    case "pull_request_create":
      return { phrase: resolve(msg("Opening a PR")), icon: "pr" };
    case "pull_request_update":
      return {
        phrase: pr ? resolve(msg`Updating PR #${{ number: pr }}`) : resolve(msg("Updating a PR")),
        icon: "pr",
      };
    case "pull_request_list":
    case "list_thread_pull_requests":
    case "t3_bot_open_prs":
      return { phrase: resolve(msg("Checking open PRs")), icon: "pr" };
    case "t3_bot_merge_check":
    case "t3_bot_merge_recheck":
      return {
        phrase: pr ? resolve(msg`Checking PR #${{ number: pr }}`) : resolve(msg("Checking a PR")),
        icon: "pr",
      };
    case "watch_pull_request":
      return {
        phrase: pr ? resolve(msg`Watching PR #${{ number: pr }}`) : resolve(msg("Watching a PR")),
        icon: "pr",
      };
    case "unwatch_pull_request":
      return {
        phrase: pr
          ? resolve(msg`Unwatching PR #${{ number: pr }}`)
          : resolve(msg("Stopping PR watch")),
        icon: "pr",
      };
    case "link_pull_request":
    case "link_pull_requests":
      return {
        phrase: pr ? resolve(msg`Linking PR #${{ number: pr }}`) : resolve(msg("Linking a PR")),
        icon: "pr",
      };
    case "unlink_pull_request":
    case "unlink_pull_requests":
      return {
        phrase: pr ? resolve(msg`Unlinking PR #${{ number: pr }}`) : resolve(msg("Unlinking a PR")),
        icon: "pr",
      };
    case "write_pull_request_guides":
    case "read_pull_request_guide":
      return { phrase: resolve(msg("Checking PR guide")), icon: "pr" };
    case "ci_logs":
      return {
        phrase: pr
          ? resolve(msg`Checking CI on PR #${{ number: pr }}`)
          : resolve(msg("Checking CI logs")),
        icon: "pr",
      };
    case "ci_rerun":
      return {
        phrase: pr
          ? resolve(msg`Re-running CI on PR #${{ number: pr }}`)
          : resolve(msg("Re-running CI")),
        icon: "pr",
      };

    // Issues
    case "read_issue":
      return {
        phrase: issue
          ? resolve(msg`Reading issue #${{ number: issue }}`)
          : resolve(msg("Reading an issue")),
        icon: "search",
      };
    case "list_issues":
    case "list_thread_issues":
      return { phrase: resolve(msg("Checking issues")), icon: "search" };
    case "create_issue":
      return { phrase: resolve(msg("Filing an issue")), icon: "file" };
    case "comment_on_issue":
      return {
        phrase: issue
          ? resolve(msg`Replying on issue #${{ number: issue }}`)
          : resolve(msg("Replying on an issue")),
        icon: "message",
      };
    case "set_issue_state":
    case "link_issue":
    case "unlink_issue":
      return {
        phrase: issue
          ? resolve(msg`Updating issue #${{ number: issue }}`)
          : resolve(msg("Updating an issue")),
        icon: "tool",
      };

    // Bot messaging & user asks
    case "t3_bot_message": {
      const bot = safeShortName(input?.bot);
      return {
        phrase: bot ? resolve(msg`Messaging ${{ bot }}`) : resolve(msg("Messaging a Bot")),
        icon: "message",
      };
    }
    case "t3_bot_group_message":
    case "t3_peer_group_deliver": {
      const group = safeShortName(input?.group);
      return {
        phrase: group ? resolve(msg`Posting in ${{ group }}`) : resolve(msg("Posting in a group")),
        icon: "message",
      };
    }
    case "t3_bot_list":
      return { phrase: resolve(msg("Checking Bots")), icon: "message" };
    case "t3_bot_create": {
      const name = safeShortName(input?.name);
      return {
        phrase: name ? resolve(msg`Creating ${{ bot: name }}`) : resolve(msg("Creating a Bot")),
        icon: "delegate",
      };
    }
    case "t3_bot_ask":
    case "t3_bot_linked_shared_ask":
    case "request_secret":
      return { phrase: resolve(msg("Waiting for you")), icon: "waiting" };
    case "t3_bot_already_handled":
    case "t3_bot_linked_user_activity":
      return { phrase: resolve(msg("Checking recent threads")), icon: "search" };
    case "t3_bot_question_close":
      return { phrase: resolve(msg("Closing a question")), icon: "waiting" };
    case "send_to_user":
      return { phrase: resolve(msg("Sending a message")), icon: "message" };

    // Threads & delegation
    case "delegate_task":
      return { phrase: resolve(msg("Starting a worker")), icon: "delegate" };
    case "task_status":
      return { phrase: resolve(msg("Checking a worker")), icon: "delegate" };
    case "task_cancel":
    case "t3_thread_interrupt":
    case "t3_workflow_stop":
      return { phrase: resolve(msg("Stopping a task")), icon: "delegate" };
    case "orchestrator_capabilities":
      return { phrase: resolve(msg("Checking models")), icon: "delegate" };
    case "t3_thread_launch":
    case "t3_thread_start":
    case "create_threads":
    case "t3_thread_import":
      return { phrase: resolve(msg("Starting a thread")), icon: "delegate" };
    case "t3_thread_read":
      return { phrase: resolve(msg("Reading a thread")), icon: "delegate" };
    case "t3_thread_list":
      return { phrase: resolve(msg("Checking threads")), icon: "delegate" };
    case "t3_thread_send":
    case "t3_thread_send_attachments":
      return { phrase: resolve(msg("Messaging a thread")), icon: "message" };
    case "t3_thread_search":
      return { phrase: resolve(msg("Searching threads")), icon: "search" };
    case "t3_thread_wait":
    case "t3_background_wait":
    case "t3_bot_wait":
      return { phrase: resolve(msg("Waiting on a task")), icon: "routine" };
    case "t3_thread_organize":
    case "t3_thread_update":
    case "t3_thread_move":
    case "t3_bot_worker_move":
    case "t3_peer_worker_move":
    case "t3_thread_configure":
    case "t3_thread_configuration":
    case "t3_thread_fork":
    case "t3_thread_merge_back":
    case "t3_thread_transfer":
    case "t3_thread_transfers":
    case "t3_thread_handoff":
    case "t3_thread_group":
    case "t3_submit_output":
      return { phrase: resolve(msg("Updating a thread")), icon: "delegate" };
    case "t3_workflow":
      return { phrase: resolve(msg("Running a workflow")), icon: "delegate" };
    case "t3_bot_approval":
    case "t3_bot_linked_worker_approval":
      return { phrase: resolve(msg("Handling an approval")), icon: "waiting" };
    case "t3_pending_request":
    case "t3_pending_request_list":
    case "t3_pending_request_read":
    case "t3_pending_request_respond":
      return { phrase: resolve(msg("Checking requests")), icon: "waiting" };
    case "t3_queue":
    case "t3_queue_list":
    case "t3_queue_read":
    case "t3_queue_edit":
    case "t3_queue_cancel":
    case "t3_queue_reorder":
    case "t3_queue_promote_to_steer":
      return { phrase: resolve(msg("Checking queued work")), icon: "delegate" };
    case "t3_project_list":
    case "t3_project_read":
    case "t3_project_create":
    case "t3_project_update":
    case "t3_project_delete":
    case "t3_project_clone":
    case "t3_bot_project_lookup":
    case "t3_bot_projects_update":
      return { phrase: resolve(msg("Checking projects")), icon: "delegate" };
    case "t3_worktree_list":
    case "t3_worktree_status":
    case "t3_worktree_handoff":
      return { phrase: resolve(msg("Checking branches")), icon: "delegate" };
    case "t3_environment_read":
    case "t3_environment_links":
    case "t3_environment_link":
    case "t3_environment_unlink":
    case "t3_environment_preferences_update":
    case "t3_bot_nuko_status":
      return { phrase: resolve(msg("Checking machines")), icon: "computer" };
    case "t3_bot_open_work_close":
    case "t3_bot_open_work_reported":
      return { phrase: resolve(msg("Updating open work")), icon: "delegate" };

    // Browser & preview
    case "preview_open":
    case "preview_navigate":
      return {
        phrase: site ? resolve(msg`Opening ${{ site }}`) : resolve(msg("Opening a page")),
        icon: "browser",
      };
    case "preview_snapshot":
    case "preview_status":
    case "t3_preview_list":
      return { phrase: resolve(msg("Looking at the page")), icon: "browser" };
    case "preview_act":
    case "preview_click":
    case "preview_press":
    case "preview_type":
    case "preview_hover":
    case "preview_select":
    case "preview_drag":
    case "preview_upload":
    case "preview_scroll":
    case "preview_resize":
    case "preview_evaluate":
    case "preview_wait_for":
    case "preview_dialog":
    case "preview_set_appearance":
    case "preview_recording_start":
    case "preview_recording_stop":
    case "t3_preview_close":
      return {
        phrase: site ? resolve(msg`Using ${{ site }}`) : resolve(msg("Using the browser")),
        icon: "browser",
      };
    case "html_preview":
    case "html_render":
      return { phrase: resolve(msg("Rendering a page")), icon: "browser" };

    // Devices & desktop / computer use
    case "device_list":
    case "device_open":
    case "device_screenshot":
    case "device_close":
      return { phrase: resolve(msg("On the device")), icon: "computer" };
    case "cua_repl.js":
    case "t3_bot_run":
    case "t3_bot_linked_run":
    case "t3_bot_linked_secret_run":
    case "bash":
    case "shell":
    case "run_command":
      return { phrase: resolve(msg("On its computer")), icon: "computer" };

    // Memory recall, notes & history
    case "t3_bot_recall":
      return { phrase: resolve(msg("Searching memory")), icon: "memory" };
    case "t3_bot_memory_read":
      return { phrase: resolve(msg("Checking memory")), icon: "memory" };
    case "t3_bot_remember":
    case "t3_bot_share":
      return { phrase: resolve(msg("Saving to memory")), icon: "memory" };
    case "t3_bot_forget":
      return { phrase: resolve(msg("Updating memory")), icon: "memory" };
    case "t3_bot_note_read":
    case "t3_bot_note_search":
      return { phrase: resolve(msg("Reading notes")), icon: "memory" };
    case "t3_bot_note_write":
    case "t3_bot_note_delete":
      return { phrase: resolve(msg("Updating notes")), icon: "memory" };
    case "t3_bot_history_search":
      return { phrase: resolve(msg("Searching history")), icon: "memory" };
    case "t3_bot_instructions":
    case "t3_bot_preferences_append":
    case "t3_bot_knowledge":
    case "t3_bot_rsi":
    case "t3_bot_recipe":
    case "t3_bot_voice":
    case "t3_bot_intent":
      return { phrase: resolve(msg("Updating settings")), icon: "memory" };
    case "t3_bot_goals_update":
      return { phrase: resolve(msg("Updating goals")), icon: "routine" };
    case "t3_bot_promises":
      return { phrase: resolve(msg("Checking promises")), icon: "routine" };
    case "t3_bot_propose":
      return { phrase: resolve(msg("Drafting a proposal")), icon: "file" };
    case "t3_bot_notifications":
      return { phrase: resolve(msg("Checking alerts")), icon: "tool" };
    case "t3_bot_skill":
    case "skill":
      return { phrase: resolve(msg("Loading a skill")), icon: "tool" };

    // Routines & schedules
    case "t3_bot_routine_list":
    case "list_scheduled_tasks":
      return { phrase: resolve(msg("Checking routines")), icon: "routine" };
    case "t3_bot_routine_save":
    case "schedule_task":
    case "update_scheduled_task":
      return { phrase: resolve(msg("Updating a routine")), icon: "routine" };
    case "delete_scheduled_task":
      return { phrase: resolve(msg("Removing a routine")), icon: "routine" };
    case "run_scheduled_task_now":
      return { phrase: resolve(msg("Running a routine")), icon: "routine" };
    case "t3_bot_routine_watch":
    case "t3_bot_watch_add":
    case "t3_bot_watch_remove":
    case "t3_bot_watch_batch":
      return { phrase: resolve(msg("Updating watches")), icon: "routine" };
    case "t3_bot_check_back":
      return { phrase: resolve(msg("Setting a reminder")), icon: "routine" };

    // Files & search
    case "t3_bot_file_read":
    case "read":
    case "read_file":
    case "view_file":
      return { phrase: resolve(msg("Reading a file")), icon: "file" };
    case "t3_bot_file_write":
      return {
        phrase:
          input?.action === "create"
            ? resolve(msg("Drafting the file"))
            : resolve(msg("Editing a file")),
        icon: "file",
      };
    case "write":
    case "write_file":
      return { phrase: resolve(msg("Drafting the file")), icon: "file" };
    case "edit":
    case "edit_file":
    case "apply_patch":
      return { phrase: resolve(msg("Editing a file")), icon: "file" };
    case "glob":
    case "grep":
    case "find_by_name":
    case "grep_search":
      return { phrase: resolve(msg("Searching files")), icon: "search" };
    case "websearch":
    case "web_search":
    case "search_web":
      return { phrase: resolve(msg("Searching the web")), icon: "browser" };
    case "webfetch":
    case "web_fetch":
      return {
        phrase: site ? resolve(msg`Reading ${{ site }}`) : resolve(msg("Reading a page")),
        icon: "browser",
      };

    // MCP discovery & management
    case "t3_bot_mcp_list":
    case "t3_mcp_servers_read": {
      const server =
        typeof input?.server === "string" ? allowlistedServerName(input.server.trim()) : undefined;
      return {
        phrase: server
          ? resolve(msg`Checking ${{ tool: server }}`)
          : resolve(msg("Checking tools")),
        icon: "tool",
      };
    }
    case "t3_mcp_server_update":
    case "t3_bot_tools_update":
      return { phrase: resolve(msg("Updating tools")), icon: "tool" };
    case "tool_search":
    case "t3_tool_search":
      return { phrase: resolve(msg("Finding a tool")), icon: "search" };
    case "t3_attachment_prepare_upload":
    case "t3_attachment_discard":
      return { phrase: resolve(msg("Preparing a file")), icon: "file" };
    case "t3_theme_read":
    case "t3_theme_set":
      return { phrase: resolve(msg("Updating theme")), icon: "tool" };
    default:
      return null;
  }
}

function resolveBrowserTool(
  tool: string,
  input: Record<string, unknown> | undefined,
  resolve: M,
): { readonly phrase: string; readonly icon: NukoBotStatusIcon } {
  const lower = tool.toLowerCase();
  const site = extractSafeSite(input);
  if (/search/u.test(lower)) {
    return { phrase: resolve(msg("Searching the web")), icon: "browser" };
  }
  if (/navigate|open|new_page|scrape|crawl|map|fetch/u.test(lower)) {
    return {
      phrase: site ? resolve(msg`Checking ${{ site }}`) : resolve(msg("Browsing the web")),
      icon: "browser",
    };
  }
  if (/snapshot|screenshot/u.test(lower)) {
    return { phrase: resolve(msg("Looking at the page")), icon: "browser" };
  }
  return {
    phrase: site ? resolve(msg`Using ${{ site }}`) : resolve(msg("Using the browser")),
    icon: "browser",
  };
}

function resolveToolCall(
  rawToolName: string,
  rawInput: unknown,
  toolSurface: NukoBotToolStatusInput["toolSurface"],
  toolSourceKind: NukoBotToolStatusInput["toolSourceKind"],
  resolve: M,
  depth = 0,
): NukoBotToolStatus | null {
  const input = asRecord(rawInput);
  const { server, tool } = parseToolName(rawToolName);
  const rawTool = normalizeRawTool(rawToolName);
  const canonicalTool =
    server === undefined || T3_OR_NUKO_SERVER_RE.test(server)
      ? (resolveT3McpToolId(rawToolName) ??
        (/^t3-code-/iu.test(tool) ? /_(t3_bot_[a-z0-9_]+)$/iu.exec(tool)?.[1] : undefined) ??
        tool)
      : tool;
  const lowerTool = canonicalTool.toLowerCase();

  // Unwrap machine MCP calls (`t3_bot_mcp_call`, including OpenCode 2 prefixed names) so inner tools
  // map cleanly, while keeping rawTool pinned to the registered wrapper tool name and allowing only
  // allowlisted server labels from untrusted arguments.
  if (depth === 0 && lowerTool === "t3_bot_mcp_call") {
    const innerServer = typeof input?.server === "string" ? input.server.trim() : undefined;
    const innerTool = typeof input?.tool === "string" ? input.tool.trim() : undefined;
    const innerArgs = input?.arguments;
    const wrapperRaw = rawTool ?? "t3_bot_mcp_call";
    if (innerServer && innerTool) {
      const inner = resolveToolCall(
        `mcp__${innerServer}__${innerTool}`,
        innerArgs,
        toolSurface,
        toolSourceKind,
        resolve,
        1,
      );
      if (inner !== null) {
        return { ...inner, rawTool: wrapperRaw };
      }
    }
    const serverLabel = innerServer ? allowlistedServerName(innerServer) : undefined;
    return {
      phrase: serverLabel
        ? resolve(msg`Using ${{ tool: serverLabel }}`)
        : resolve(msg("Using a tool")),
      icon: "tool",
      rawTool: wrapperRaw,
    };
  }

  // Computer use (cua_repl.js / sky / cua-driver / computer surface)
  if (
    toolSurface === "computer" ||
    toolSourceKind === "computer" ||
    dynamicToolSurface(tool, input) === "computer" ||
    isComputerServer(server)
  ) {
    return {
      phrase: resolve(msg("On its computer")),
      icon: "computer",
      ...(rawTool ? { rawTool } : {}),
    };
  }

  // Behest & mail MCP tools
  if (isBehestOrMailServer(server) || /postmaster$/iu.test(tool)) {
    return { ...behestStatus(tool, input, resolve), ...(rawTool ? { rawTool } : {}) };
  }

  // Known T3 / Nuko / built-in tools (including relayed `mcp__nuko-*__<tool>` and OpenCode 2 thread prefixes)
  if (server === undefined || T3_OR_NUKO_SERVER_RE.test(server)) {
    const known = mapKnownTool(canonicalTool, input, resolve);
    if (known !== null) {
      return { ...known, ...(rawTool ? { rawTool } : {}) };
    }
  }

  // Browser MCP servers & browser surface
  if (isBrowserServer(server) || toolSurface === "browser" || toolSourceKind === "browser") {
    return { ...resolveBrowserTool(tool, input, resolve), ...(rawTool ? { rawTool } : {}) };
  }

  // Other MCP server tools
  if (server !== undefined) {
    if (T3_OR_NUKO_SERVER_RE.test(server)) {
      return {
        phrase: resolve(msg("Using Nuko")),
        icon: "tool",
        ...(rawTool ? { rawTool } : {}),
      };
    }
    const serverLabel = depth > 0 ? allowlistedServerName(server) : friendlyServerName(server);
    return {
      phrase: serverLabel
        ? resolve(msg`Using ${{ tool: serverLabel }}`)
        : resolve(msg("Using a tool")),
      icon: "tool",
      ...(rawTool ? { rawTool } : {}),
    };
  }

  // OpenCode-prefixed T3 tools (`t3-code-<id>_<tool>`)
  if (/^t3[-_]code[-_]/iu.test(tool)) {
    return {
      phrase: resolve(msg("Using Nuko")),
      icon: "tool",
      ...(rawTool ? { rawTool } : {}),
    };
  }

  return null;
}

/**
 * Maps a Bot tool call or work item to a short human intent phrase and matching icon.
 * Returns null for unrecognized synthetic labels so callers can fall back cleanly.
 */
export function nukoBotToolStatus(
  input: NukoBotToolStatusInput,
  resolve: M = mFallback,
): NukoBotToolStatus | null {
  const candidateTool =
    input.toolName?.trim() ||
    (input.toolTitle &&
    /^(?:mcp__|t3[-_]|pull_request_|ci_|preview_|device_|cua_repl\.js|postmaster$)/iu.test(
      input.toolTitle.trim(),
    )
      ? input.toolTitle.trim()
      : undefined);

  if (candidateTool) {
    const mapped = resolveToolCall(
      candidateTool,
      input.input,
      input.toolSurface,
      input.toolSourceKind,
      resolve,
    );
    if (mapped !== null) return mapped;
  }

  if (input.toolSurface === "computer" || input.toolSourceKind === "computer") {
    const rawTool = normalizeRawTool(candidateTool ?? input.itemType ?? undefined);
    return {
      phrase: resolve(msg("On its computer")),
      icon: "computer",
      ...(rawTool ? { rawTool } : {}),
    };
  }
  if (input.toolSurface === "browser" || input.toolSourceKind === "browser") {
    const site = extractSafeSite(asRecord(input.input));
    const rawTool = normalizeRawTool(candidateTool ?? input.itemType ?? undefined);
    return {
      phrase: site ? resolve(msg`Using ${{ site }}`) : resolve(msg("Using the browser")),
      icon: "browser",
      ...(rawTool ? { rawTool } : {}),
    };
  }

  switch (input.itemType) {
    case "command_execution":
      return {
        phrase: resolve(msg("On its computer")),
        icon: "computer",
        rawTool: "command_execution",
      };
    case "file_change":
      return {
        phrase: resolve(msg("Editing a file")),
        icon: "file",
        rawTool: "file_change",
      };
    case "file_search":
      return {
        phrase: resolve(msg("Searching files")),
        icon: "search",
        rawTool: "file_search",
      };
    case "web_search":
      return {
        phrase: resolve(msg("Searching the web")),
        icon: "browser",
        rawTool: "web_search",
      };
    case "subagent":
      return {
        phrase: resolve(msg("Running a worker")),
        icon: "delegate",
        rawTool: "subagent",
      };
    default:
      return null;
  }
}
