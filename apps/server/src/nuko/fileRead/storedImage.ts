import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

/** The tool's name as each provider reports it: bare, or behind an MCP server prefix. */
const BOT_IMAGE_TOOL = /(?:^|__|[.:/])t3_bot_(file_read|mcp_call)$/u;
const BODY_KEYS = new Set(["data", "blob", "base64"]);
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/u;
const MIN_BODY_LENGTH = 64;
const MAX_DEPTH = 32;

const decodedLength = (encoded: string) => {
  let length = encoded.length;
  while (length > 0 && encoded.charCodeAt(length - 1) === 0x3d) length--;
  return Math.floor((length * 3) / 4);
};

/**
 * `imagesOnly`: an MCP tool's result, where only an image block's bytes are an image, including
 * bytes nested under it (`{ type: "image", source: { type: "base64", data } }`).
 */
const strip = (value: unknown, depth: number, imagesOnly: boolean, inImage = false): unknown => {
  if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    const next = value.map((entry) => strip(entry, depth + 1, imagesOnly, inImage));
    return next.some((entry, index) => entry !== value[index]) ? next : value;
  }
  const record = value as Record<string, unknown>;
  const image = !imagesOnly || inImage || record.type === "image";
  let next: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(record)) {
    if (
      image &&
      BODY_KEYS.has(key) &&
      typeof entry === "string" &&
      entry.length >= MIN_BODY_LENGTH &&
      BASE64.test(entry)
    ) {
      next ??= { ...record };
      delete next[key];
      next.sizeBytes = decodedLength(entry);
      continue;
    }
    const stripped = strip(entry, depth + 1, imagesOnly, image);
    if (stripped !== entry) {
      next ??= { ...record };
      next[key] = stripped;
    }
  }
  return next ?? record;
};

/**
 * The model gets a Bot's screenshot in the tool answer; the thread stores only what the image was
 * (its type, byte count and path, from the answer's text), since a browser session reads dozens.
 */
export function nukoWithoutBotImageBytes(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool") return item;
  const tool = BOT_IMAGE_TOOL.exec(item.toolName ?? "");
  if (tool === null || typeof item.output !== "object" || item.output === null) return item;
  const output = strip(item.output, 0, tool[1] === "mcp_call");
  return output === item.output ? item : { ...item, output };
}
