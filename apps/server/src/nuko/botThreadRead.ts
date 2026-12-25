import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";

/** A Bot's default worker read: the last message, cut here, with `nextTextOffset` to read on. */
export const NUKO_BOT_READ_MAX_CHARS = 6_000;

/**
 * A Bot's first `t3_thread_read` in the messages view (no paging or continuation fields) reads the
 * last message only. Continued reads page as usual. Applied before a linked read is forwarded.
 */
export const nukoBotThreadReadParams = <P extends object>(
  scope: Pick<McpInvocationScope, "thread"> &
    Partial<Pick<McpInvocationScope, "nukoCallerRun" | "environmentId">>,
  toolName: string,
  params: P,
  environmentId?: EnvironmentId,
): P => {
  if (toolName !== "t3_thread_read") return params;
  if (scope.thread?.bot !== true || scope.thread.subagent === true) return params;
  const run = scope.nukoCallerRun;
  const worker = (params as { readonly threadId?: ThreadId }).threadId;
  if (run != null && worker !== undefined && scope.environmentId !== undefined) {
    noteWorkerRead(
      scope.environmentId,
      scope.thread.threadId,
      run.id,
      environmentId,
      worker,
      run.enteredAt,
    );
  }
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

const readsByBot = new Map<string, Map<string, { runId: RunId; at: number }>>();
const keyOf = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);

function noteWorkerRead(
  home: EnvironmentId,
  bot: ThreadId,
  runId: RunId,
  environmentId: EnvironmentId | undefined,
  worker: ThreadId,
  at: number,
) {
  const key = keyOf(home, bot);
  const workers = readsByBot.get(key) ?? new Map();
  const target = keyOf(environmentId ?? home, worker);
  if ((workers.get(target)?.at ?? -Infinity) > at) return;
  workers.delete(target);
  workers.set(target, { runId, at });
  if (workers.size > 256) workers.delete(workers.keys().next().value!);
  readsByBot.set(key, workers);
}

export function latestWorkerRead(
  home: EnvironmentId,
  bot: ThreadId,
  environmentId: EnvironmentId,
  worker: ThreadId,
) {
  return readsByBot.get(keyOf(home, bot))?.get(keyOf(environmentId, worker));
}

export const nukoThreadReadDescription = (upstream: string) =>
  upstream
    .replace("Read any thread by id.", "Read a thread.")
    .replace(" (all items)", "")
    .replace("Newest first; older:", "Newest first. Older:")
    .replace("; from the start:", ". From start:")
    .replace("Cut-off text:", "More text:")
    .replace("In your reply, name it as its", "Copy its");

// Tool has no description setter. Adjust the locally constructed tool before it is registered.
export const nukoFitThreadReadToolDescription = <
  T extends { readonly description?: string | undefined },
>(
  tool: T,
): T =>
  tool.description === undefined
    ? tool
    : Object.assign(tool, { description: nukoThreadReadDescription(tool.description) });
