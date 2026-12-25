import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as McpSchema from "effect/ai/McpSchema";
import { afterEach } from "vite-plus/test";

import { setNukoOwner } from "./owner.ts";
import { nukoOwnerToolText } from "./ownerToolText.ts";

const registration = (name: string, description: string) => ({
  tool: new McpSchema.Tool({
    name,
    title: description,
    description,
    inputSchema: {
      type: "object",
      properties: { note: { type: "string", description: `${description} (note)` } },
    },
  }),
  annotations: Context.empty(),
  handle: () => Effect.die("not called"),
});

afterEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

it.effect("renders tool text for the owner and registers it again when the owner changes", () =>
  Effect.gen(function* () {
    setNukoOwner({ name: "Alex", pronouns: "he" });
    const registered = yield* Queue.unbounded<McpSchema.Tool>();
    const owner = nukoOwnerToolText((options) => Queue.offer(registered, options.tool));

    yield* owner.register(
      registration("t3_bot_ask", "Ask {{owner}} what {{they}} {{verb:wants|want}}"),
    );
    yield* owner.register(registration("t3_thread_read", "Read a thread"));
    yield* owner.followOwner;
    const first = yield* Queue.takeN(registered, 2);
    assert.deepEqual(
      first.map((tool) => [tool.name, tool.title, tool.description]),
      [
        ["t3_bot_ask", "Ask Alex what he wants", "Ask Alex what he wants"],
        ["t3_thread_read", "Read a thread", "Read a thread"],
      ],
    );

    setNukoOwner({ name: "Alex", pronouns: "they" });
    const again = yield* Queue.take(registered);
    assert.deepEqual(
      [again.name, again.title, again.description, again.inputSchema],
      [
        "t3_bot_ask",
        "Ask Alex what they want",
        "Ask Alex what they want",
        {
          type: "object",
          properties: { note: { type: "string", description: "Ask Alex what they want (note)" } },
        },
      ],
    );
  }).pipe(Effect.scoped),
);
