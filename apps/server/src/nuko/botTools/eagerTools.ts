import type { McpThreadCaller } from "../../mcp/McpInvocationContext.ts";
import { BOT_TOOL_PREFIX } from "../../mcp/toolkits/bot/tools.ts";
import { mayDecideOffTheRecord, OFF_THE_RECORD_TOOL } from "../memory/offTheRecord/offered.ts";

/**
 * High-frequency Bot tools listed eagerly in deferred/deferred-proxy MCP sessions.
 * Specialized or infrequent Bot tools (RSI, routines, knowledge, merge checks, file writes,
 * machine MCP bridges, settings) stay deferred behind `tool_search` / `tool_call`, cutting
 * eager Bot schema overhead by >65% while remaining immediately discoverable and callable.
 */
export const NUKO_CORE_EAGER_BOT_TOOLS: ReadonlySet<string> = new Set([
  "t3_bot_memory_read",
  "t3_bot_note_read",
  "t3_bot_note_write",
  "t3_bot_note_search",
  "t3_bot_recall",
  "t3_bot_remember",
  "t3_bot_open_work_reported",
  "t3_bot_open_work_close",
  "t3_bot_order_name",
  "t3_bot_file_read",
  "t3_bot_approval",
  "t3_bot_ask",
  "t3_bot_question_close",
  "t3_bot_list",
  "t3_bot_message",
  "t3_bot_skill",
]);

/** Read-only Bot tools listed eagerly to a heartbeat worker in deferred mode. */
const NUKO_HEARTBEAT_EAGER_BOT_TOOLS: ReadonlySet<string> = new Set(["t3_bot_memory_read"]);

/**
 * Decides whether a `t3_bot_*` tool is eagerly listed in `deferred` or `deferred-proxy` mode.
 * Non-Bot threads pay zero eager Bot schema tokens and still find `t3_bot_list`, `t3_bot_message`,
 * `t3_bot_mcp_list`, and `t3_bot_mcp_call` through `tool_search` when needed.
 */
export const nukoIsEagerBotTool = (
  thread: McpThreadCaller | undefined,
  target: string,
): boolean => {
  if (!target.startsWith(BOT_TOOL_PREFIX)) return false;
  if (target === OFF_THE_RECORD_TOOL) return thread !== undefined && mayDecideOffTheRecord(thread);
  if (thread?.bot === true && thread.subagent !== true) {
    return NUKO_CORE_EAGER_BOT_TOOLS.has(target);
  }
  if (thread?.routineMemoryOf !== undefined && !thread.subagent) {
    return target === "t3_bot_memory_read" || target === "t3_bot_recall";
  }
  if (thread?.heartbeatOf !== undefined) {
    return NUKO_HEARTBEAT_EAGER_BOT_TOOLS.has(target);
  }
  return false;
};
