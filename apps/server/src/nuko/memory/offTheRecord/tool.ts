import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { OFF_THE_RECORD_TOOL } from "./offered.ts";

export const OffTheRecordResult = Schema.Struct({
  keptOut: Schema.Array(Schema.String),
  until: Schema.optional(Schema.String),
  notFound: Schema.optional(
    Schema.Array(Schema.Struct({ asked: Schema.String, didYouMean: Schema.Array(Schema.String) })),
  ),
  savedThisTurn: Schema.optional(Schema.Array(Schema.String)),
  stillKnown: Schema.optional(Schema.Array(Schema.String)),
  next: Schema.optional(Schema.String),
});
export type OffTheRecordResult = typeof OffTheRecordResult.Type;

const OffTheRecord = Tool.make(OFF_THE_RECORD_TOOL, {
  description:
    'Keeps messages from {{owner}}, and your answers to them, out of memory; otherwise they are remembered when your turn ends. Call it first whenever {{owner}} may want that, in any words or language, also for part of a message or an earlier one. `covers`: "hour" from that message on, unless {{owner}} limits it to one thing ("just this one") or you can\'t tell if they meant it, then "message". Not for words only mentioned or quoted: an incognito window, an unsaved file, "I don\'t remember".',
  parameters: Schema.Struct({
    messages: Schema.Array(Schema.String).annotate({
      description: "First few words of each, copied exactly.",
    }),
    covers: Schema.Literals(["hour", "message"]),
  }),
  success: OffTheRecordResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    EventSink.EventSinkV2,
    SqlClient.SqlClient,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessItMayKeepOffTheRecord);

export const OffTheRecordToolkit = Toolkit.make(OffTheRecord);
