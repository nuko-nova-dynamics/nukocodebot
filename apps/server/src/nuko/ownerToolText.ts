import type { NukoOwner } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import type * as McpServer from "effect/ai/McpServer";

import { hasOwnerTokens, nukoOwner, nukoOwnerChanges, renderOwnerJson } from "./owner.ts";

type ToolRegistration = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

// Title, description, input and output schemas: every string the tool's listing carries.
const rendered = (options: ToolRegistration, who: NukoOwner): ToolRegistration => ({
  ...options,
  tool: new McpSchema.Tool(renderOwnerJson({ ...options.tool }, who)),
});

/**
 * Every tool's title, description and schemas leave the server through the MCP server's tool
 * registration, so McpHttpServer passes registrations through `register`: tool text with owner
 * tokens is rendered there. `followOwner` registers those tools again when the owner changes; the
 * same name replaces the old entry and clients get tools/list_changed.
 */
export const nukoOwnerToolText = <E>(
  registerTool: (options: ToolRegistration) => Effect.Effect<void, E>,
) => {
  const withOwnerText: Array<ToolRegistration> = [];
  let renderedFor = nukoOwner();
  return {
    register: (options: ToolRegistration): Effect.Effect<void, E> => {
      if (!hasOwnerTokens(JSON.stringify(options.tool))) return registerTool(options);
      withOwnerText.push(options);
      return registerTool(rendered(options, renderedFor));
    },
    followOwner: Effect.suspend(() =>
      withOwnerText.length === 0
        ? Effect.void
        : nukoOwnerChanges.pipe(
            Stream.filter(
              (who) => who.name !== renderedFor.name || who.pronouns !== renderedFor.pronouns,
            ),
            Stream.runForEach((who) => {
              renderedFor = who;
              return Effect.forEach(
                withOwnerText,
                (options) => registerTool(rendered(options, who)),
                {
                  discard: true,
                },
              );
            }),
            Effect.forkScoped,
            Effect.asVoid,
          ),
    ),
  };
};
