import type {
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadRun,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { nukoWorkerReplyFields, replyNeedsBot } from "./workerReplies.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const ADDS_NOTHING = new Set(["assistant_message", "reasoning", "checkpoint", "notification"]);
const ADDS_NOTHING_TOOL =
  /(?:^|__)(?:(?:un)?watch_pull_request|t3_background_wait|ToolSearch|TaskStop)$/u;
const BOT_MESSAGE_TOOL = /(?:^|__)t3_bot_message$/u;

const words = (text: string) => text.replace(/\s+/gu, " ").trim();

export const nukoReportedLast = Effect.fn("Nuko.reportedLast")(function* (
  sql: SqlClient,
  runId: RunId,
  botThreadId: ThreadId,
  botName?: string,
) {
  const items = yield* sql<{
    readonly type: string;
    readonly tool: string | null;
    readonly payload: string | null;
  }>`
    SELECT type, json_extract(payload_json, '$.toolName') AS tool,
      CASE WHEN type = 'assistant_message' OR json_extract(payload_json, '$.toolName') LIKE '%t3_bot_message'
        THEN payload_json END AS payload
    FROM orchestration_v2_projection_turn_items
    WHERE run_id = ${runId} ORDER BY ordinal
  `;
  const at = items.findLastIndex(({ tool }) => tool !== null && BOT_MESSAGE_TOOL.test(tool));
  const report = items[at]?.payload == null ? undefined : decodeJson(items[at].payload);
  if (
    !Predicate.isObject(report) ||
    report.status !== "completed" ||
    !Predicate.isObject(report.input) ||
    typeof report.input.message !== "string" ||
    compactDynamicToolOutput(report.output, String(report.toolName))?.isError === true ||
    !encodeJson(report.output ?? null).includes(botThreadId)
  )
    return false;
  const reported = words(report.input.message);
  return items.slice(at + 1).every(({ type, tool, payload }) => {
    if (tool !== null) return ADDS_NOTHING_TOOL.test(tool);
    if (!ADDS_NOTHING.has(type)) return false;
    if (type !== "assistant_message" || payload === null) return true;
    const item = decodeJson(payload);
    const closing = words(
      Predicate.isObject(item) && typeof item.text === "string" ? item.text : "",
    );
    const mayHoldMore = closing.length > reported.length || replyNeedsBot(closing, botName);
    return !mayHoldMore || reported.includes(closing);
  });
});

const checkedRuns = new WeakMap<SqlClient, Map<string, boolean>>();

export const nukoWorkerRunFields = Effect.fn("Nuko.workerRunFields")(function* (
  scope: McpInvocationScope,
  input: OrchestratorMcpThreadReadInput,
  recentRuns: ReadonlyArray<OrchestratorMcpThreadRun>,
) {
  const fields = yield* nukoWorkerReplyFields(scope, input, recentRuns);
  const watcher = scope.client?.senderThread;
  const after = input.nukoWatchAfter;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient));
  if (watcher === undefined || after === undefined || sql === undefined) return fields;
  const runs = fields.recentRuns ?? recentRuns;
  const newest = runs.reduce((latest, run) => Math.max(latest, run.ordinal), 0);
  const reported = new Set<RunId>();
  const checked = checkedRuns.get(sql) ?? new Map<string, boolean>();
  checkedRuns.set(sql, checked);
  for (const run of runs) {
    if (run.status !== "completed" || (run.ordinal <= after && run.ordinal !== newest)) continue;
    const key = `${run.runId} ${watcher.threadId}`;
    const last =
      checked.get(key) ??
      (yield* nukoReportedLast(sql, run.runId, watcher.threadId, watcher.title).pipe(
        Effect.orElseSucceed(() => false),
      ));
    checked.delete(key);
    checked.set(key, last);
    if (checked.size > 256) checked.delete(checked.keys().next().value!);
    if (last) reported.add(run.runId);
  }
  if (reported.size === 0) return fields;
  return {
    recentRuns: runs.map((run) => {
      if (!reported.has(run.runId)) return run;
      const { nukoReplyOrigin: _origin, nukoReplyAsks: _asks, ...rest } = run;
      return { ...rest, nukoReportedLast: true as const };
    }),
  };
});
