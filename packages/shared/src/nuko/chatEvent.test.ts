import { describe, expect, it } from "vite-plus/test";

import { compactDynamicToolOutput } from "../toolOutput.ts";
import { nukoBotActionOf, nukoChatEventFromToolItem } from "./chatEvent.ts";

const event = { kind: "routine", action: "created", routineId: "task-1", title: "Morning brief" };
// What a provider reports for a T3 tool: the result as JSON text in a content block.
const raw = [{ type: "text", text: JSON.stringify({ routineId: "task-1", nukoChat: event }) }];

describe("Nuko chat events", () => {
  it("keeps a Bot tool's chat line through compaction", () => {
    const output = compactDynamicToolOutput(raw);
    expect((output as { nukoChat?: unknown } | undefined)?.nukoChat).toEqual(event);
    expect(
      nukoChatEventFromToolItem({ toolName: "mcp__t3-code__t3_bot_routine_save", output }),
    ).toEqual(event);
  });

  it("keeps the approval card a routine watch asks for", () => {
    const waiting = {
      kind: "routine",
      action: "waiting",
      routineId: "task-1",
      title: "Mail",
      requestedAt: "2026-12-01T10:00:00.000Z",
    };
    const output = compactDynamicToolOutput([
      { type: "text", text: JSON.stringify({ routineId: "task-1", nukoChat: waiting }) },
    ]);
    expect(
      nukoChatEventFromToolItem({ toolName: "mcp__t3-code__t3_bot_routine_watch", output }),
    ).toEqual(waiting);
  });

  it("draws no line for another tool, a failed call, or an event it does not know", () => {
    const output = compactDynamicToolOutput(raw);
    expect(nukoChatEventFromToolItem({ toolName: "mcp__acme__t3_bot_routine_save", output })).toBe(
      undefined,
    );
    expect(nukoChatEventFromToolItem({ toolName: "t3_note_write", output })).toBe(undefined);
    expect(
      nukoChatEventFromToolItem({
        toolName: "t3_bot_routine_save",
        output: { ...output, isError: true },
      }),
    ).toBe(undefined);
    const unknown = compactDynamicToolOutput([
      { type: "text", text: JSON.stringify({ nukoChat: { kind: "later", x: 1 } }) },
    ]);
    expect(nukoChatEventFromToolItem({ toolName: "t3_bot_routine_save", output: unknown })).toBe(
      undefined,
    );
  });

  it("names a worker the Bot started as a line, and no other item", () => {
    expect(
      nukoBotActionOf({ type: "thread_created", targetThreadId: "w1", title: "Fix CI" } as never),
    ).toEqual({ kind: "worker", threadId: "w1", title: "Fix CI" });
    expect(nukoBotActionOf({ type: "reasoning" } as never)).toBeNull();
  });
});
