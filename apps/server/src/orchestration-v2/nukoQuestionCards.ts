import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { nukoChatEventFromToolItem } from "@t3tools/shared/nuko/chatEvent";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";

const decodeTurnItemJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

/**
 * The question id of a completed `t3_bot_ask` tool item that draws a card in Bot chat, or null.
 * Compacts raw MCP tool outputs first so stored SQLite rows match what clients render.
 */
export function nukoDrawnQuestionIdOfTurnItem(item: OrchestrationV2TurnItem): string | null {
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  const event = nukoChatEventFromToolItem({
    toolName: item.toolName,
    output: compactDynamicToolOutput(item.output, item.toolName),
  });
  return event?.kind === "question" ? event.questionId : null;
}

/** Decodes a stored `dynamic_tool` turn-item payload and returns its drawn question id, or null. */
export function nukoDrawnQuestionIdFromPayloadJson(payloadJson: string): string | null {
  const decoded = decodeTurnItemJson(payloadJson);
  if (decoded._tag === "None") return null;
  return nukoDrawnQuestionIdOfTurnItem(decoded.value);
}
