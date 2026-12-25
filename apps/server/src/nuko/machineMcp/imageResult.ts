import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const isCallToolResult = Schema.is(McpSchema.CallToolResult);

/**
 * A Bot sees a t3_bot_mcp_call image as image content, with its bytes kept out of the text and
 * the structured result. A linked server's call gets the bytes once, in the JSON text.
 */
export const nukoMachineMcpImages = Effect.fn("Nuko.machineMcpImages")(function* (result: unknown) {
  if (!isCallToolResult(result) || result.isError === true) return result;
  const part = result.structuredContent;
  if (!Predicate.isObject(part) || !Array.isArray(part.content)) return result;
  const blocks = part.content as ReadonlyArray<Record<string, unknown>>;
  if (!blocks.some((block) => block.type === "image" && typeof block.data === "string"))
    return result;
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const metadata = {
    ...part,
    content: blocks.map(({ data: _data, ...block }) => block),
  };
  if (Option.isNone(scope) || scope.value.thread === undefined) {
    return new McpSchema.CallToolResult({
      isError: false,
      structuredContent: metadata,
      content: [{ type: "text", text: encodeJson(part) }],
    });
  }
  return new McpSchema.CallToolResult({
    isError: false,
    structuredContent: metadata,
    content: [
      { type: "text", text: encodeJson(metadata) },
      ...blocks.flatMap((block) =>
        block.type === "image" && typeof block.data === "string"
          ? [
              {
                type: "image" as const,
                data: new Uint8Array(Buffer.from(block.data, "base64")),
                mimeType: String(block.mimeType),
              },
            ]
          : [],
      ),
    ],
  });
});
