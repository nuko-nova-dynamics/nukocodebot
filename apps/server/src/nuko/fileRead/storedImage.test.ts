import { assert, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { nukoWithoutBotImageBytes } from "./storedImage.ts";

it("strips image bytes from bot file-read and MCP tool items while keeping non-image MCP data", () => {
  const bytes = "A".repeat(200);
  for (const [toolName, keepStructuredData] of [
    ["mcp__nuko__t3_bot_file_read", false],
    ["nuko.t3_bot_file_read", false],
    ["mcp__t3-code__t3_bot_mcp_call", true],
  ] as const) {
    const item = {
      type: "dynamic_tool",
      toolName,
      output: {
        structuredContent: { content: [{ type: "text", text: "ok" }], data: bytes },
        content: [
          { type: "image", data: bytes, mimeType: "image/png" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: bytes } },
        ],
      },
    } as unknown as OrchestrationV2TurnItem;
    const stored = nukoWithoutBotImageBytes(item) as unknown as {
      output: {
        structuredContent: { data?: string; sizeBytes?: number };
        content: ReadonlyArray<Record<string, unknown>>;
      };
    };
    if (keepStructuredData) {
      assert.strictEqual(stored.output.structuredContent.data, bytes);
    } else {
      assert.isUndefined(stored.output.structuredContent.data);
      assert.strictEqual(stored.output.structuredContent.sizeBytes, 150);
    }
    assert.deepStrictEqual(stored.output.content[0], {
      type: "image",
      mimeType: "image/png",
      sizeBytes: 150,
    });
    assert.deepStrictEqual(stored.output.content[1], {
      type: "image",
      source: { type: "base64", media_type: "image/png", sizeBytes: 150 },
    });
  }
});
