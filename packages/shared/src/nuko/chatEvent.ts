import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_CHAT_OUTPUT_KEY, NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import { NUKO_JOB_STATUS_OUTPUT_KEY, NukoJobStatus } from "@t3tools/contracts/nuko/jobStatus";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeEvent = Schema.decodeUnknownOption(NukoBotChatEvent);
const decodeJobStatus = Schema.decodeUnknownOption(NukoJobStatus);

/**
 * Keeps a Bot tool's chat event through the compaction every stored tool result goes through.
 * `output` is upstream's compact output, which declares no Nuko field.
 */
export function nukoCompactChatOutput(
  data: { readonly [key: PropertyKey]: unknown },
  output: object,
): void {
  const event = Option.getOrUndefined(decodeEvent(data[NUKO_CHAT_OUTPUT_KEY]));
  if (event !== undefined) (output as { nukoChat?: NukoBotChatEvent }).nukoChat = event;
  const jobStatus = Option.getOrUndefined(decodeJobStatus(data[NUKO_JOB_STATUS_OUTPUT_KEY]));
  if (jobStatus !== undefined)
    (output as { nukoJobStatus?: NukoJobStatus }).nukoJobStatus = jobStatus;
}

/** The tools whose results may carry a chat event. */
const NUKO_CHAT_TOOLS: ReadonlySet<string> = new Set([
  "t3_bot_routine_save",
  "t3_bot_routine_watch",
  "t3_bot_remember",
  "t3_bot_share",
  "t3_bot_instructions",
  "t3_bot_ask",
  "t3_thread_send",
  "t3_bot_message",
  "t3_bot_group_message",
  "t3_bot_approval",
]);

const NUKO_SEND_TOOLS: ReadonlySet<string> = new Set(["send_to_user"]);

// The spellings providers give T3 tools: `mcp__t3-code__x`, `t3-code.x`, or the bare name.
const T3_TOOL_NAME =
  /^(?:mcp__(?:t3-code|t3_code|t3code|t3-code-direct)__|(?:t3-code|t3_code|t3code|t3-code-direct)[.:/])?(?<tool>[a-z0-9_]+)$/iu;

function isT3ToolIn(tools: ReadonlySet<string>, toolName: string | null | undefined): boolean {
  const tool = toolName == null ? undefined : T3_TOOL_NAME.exec(toolName.trim())?.groups?.tool;
  return tool !== undefined && tools.has(tool);
}

const NUKO_BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set([
  "t3_bot_note_write",
  "t3_bot_note_delete",
  "t3_bot_remember",
  "t3_bot_forget",
  "t3_bot_open_work_reported",
  "t3_bot_open_work_close",
  "t3_bot_order_name",
]);

/** Whether a tool call only records something, so the text before it can be the whole answer. */
export function nukoIsBookkeeping(item: OrchestrationV2TurnItem | undefined): boolean {
  return item?.type === "dynamic_tool" && isT3ToolIn(NUKO_BOOKKEEPING_TOOLS, item.toolName);
}

/**
 * The chat event of a completed tool item, as clients receive it: the server already compacted
 * its output. Only Nuko's Bot tools count, so no other tool can draw a line in a Bot's chat.
 */
export function nukoChatEventFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): NukoBotChatEvent | undefined {
  if (!isT3ToolIn(NUKO_CHAT_TOOLS, item.toolName)) return undefined;
  const output = item.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const fields = output as { readonly [key: string]: unknown };
  if (fields.isError === true) return undefined;
  return Option.getOrUndefined(decodeEvent(fields[NUKO_CHAT_OUTPUT_KEY]));
}

export function nukoJobStatusFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): NukoJobStatus | undefined {
  if (!isT3ToolIn(NUKO_SEND_TOOLS, item.toolName)) return undefined;
  const { output } = item;
  if (typeof output !== "object" || output === null || !(NUKO_JOB_STATUS_OUTPUT_KEY in output))
    return undefined;
  return Option.getOrUndefined(decodeJobStatus(output[NUKO_JOB_STATUS_OUTPUT_KEY]));
}

/** Something a Bot did that its chat shows as one line: a tool's chat event, or a worker it started. */
export type NukoBotAction =
  | NukoBotChatEvent
  | { readonly kind: "worker"; readonly threadId: ThreadId; readonly title: string | null };

/**
 * The line a turn item of a Bot's own thread draws, or null. The server marks which tool results
 * are chat lines; a worker the Bot started is its own turn item.
 */
export function nukoBotActionOf(item: OrchestrationV2TurnItem): NukoBotAction | null {
  if (item.type === "thread_created") {
    return { kind: "worker", threadId: item.targetThreadId, title: item.title ?? null };
  }
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  return nukoChatEventFromToolItem(item) ?? null;
}
