import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import type * as McpServer from "effect/ai/McpServer";

type ToolRegistration = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

const isInvalidParams = Schema.is(McpSchema.InvalidParams);

const EFFECT_TEXT_OVER_LIMIT =
  /Expected a value with a length of at most (\d+)\n {2}at ((?:\[[^\]\n]+\])+)/gu;

const valueAt = (args: unknown, path: string) =>
  [...path.matchAll(/\[([^\]]+)\]/gu)].reduce<unknown>(
    (value, [, key]) =>
      (value as Record<string, unknown> | null | undefined)?.[key!.replace(/^"|"$/gu, "")],
    args,
  );

export const nukoSaysTextLength = (options: ToolRegistration): ToolRegistration => ({
  ...options,
  handle: (payload) =>
    options.handle(payload).pipe(
      Effect.mapError((error) =>
        isInvalidParams(error)
          ? new McpSchema.InvalidParams({
              message: error.message.replace(
                EFFECT_TEXT_OVER_LIMIT,
                (said, max: string, path: string) => {
                  const text = valueAt(payload, path);
                  return typeof text === "string"
                    ? `This text is ${text.length} characters and at most ${max} fit, so cut at least ${text.length - Number(max)}\n  at ${path}`
                    : said;
                },
              ),
            })
          : error,
      ),
    ),
});
