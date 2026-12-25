import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

const isCallToolResult = Schema.is(McpSchema.CallToolResult);

/** The structured part is the tool's own encoded JSON, so it always serializes. */
const forBot = (data: string, metadata: Record<string, unknown>) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent: metadata,
    content: [
      { type: "text", text: JSON.stringify(metadata) },
      {
        type: "image",
        data: new Uint8Array(Buffer.from(data, "base64")),
        mimeType: String(metadata.mimeType),
      },
    ],
  });

/** A forwarded call reads only the text, so the bytes travel there and only there. */
const forLinkedServer = (part: Record<string, unknown>, metadata: Record<string, unknown>) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent: metadata,
    content: [{ type: "text", text: JSON.stringify(part) }],
  });

/**
 * A Bot sees an image from t3_bot_file_read as image content, the way the screenshot tools hand
 * one over, with the bytes kept out of the structured result. A linked server's call gets the
 * bytes once, in the JSON text.
 */
export const nukoImageResult = Effect.fn("Nuko.imageResult")(function* (result: unknown) {
  if (!isCallToolResult(result) || result.isError === true) return result;
  const part = result.structuredContent;
  if (!Predicate.isObject(part) || part.kind !== "image" || typeof part.data !== "string")
    return result;
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const { data, ...metadata } = part;
  return Option.isSome(scope) && scope.value.thread !== undefined
    ? forBot(data, metadata)
    : forLinkedServer(part, metadata);
});
