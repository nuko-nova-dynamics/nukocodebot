import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

/** A Bot's default worker read: the last message, cut here, with `nextTextOffset` to read on. */
export const NUKO_BOT_READ_MAX_CHARS = 6_000;

/**
 * A Bot's first `t3_thread_read` in the messages view (no paging or continuation fields) reads the
 * last message only. Continued reads page as usual. Applied before a linked read is forwarded.
 */
export const nukoBotThreadReadParams = <P extends object>(
  scope: Pick<McpInvocationScope, "thread">,
  toolName: string,
  params: P,
): P => {
  if (toolName !== "t3_thread_read") return params;
  if (scope.thread?.bot !== true || scope.thread.subagent === true) return params;
  const read = params as {
    readonly view?: string;
    readonly limit?: number;
    readonly maxCharsPerItem?: number;
    readonly beforePosition?: number;
    readonly afterPosition?: number;
    readonly itemId?: string;
    readonly textOffset?: number;
  };
  if (
    read.limit !== undefined ||
    read.maxCharsPerItem !== undefined ||
    read.beforePosition !== undefined ||
    read.afterPosition !== undefined ||
    read.itemId !== undefined ||
    read.textOffset !== undefined
  )
    return params;
  if (read.view !== undefined && read.view !== "messages") return params;
  return { ...params, limit: 1, maxCharsPerItem: NUKO_BOT_READ_MAX_CHARS };
};
