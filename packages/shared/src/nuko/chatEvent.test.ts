import { describe, expect, it } from "vite-plus/test";

import { compactDynamicToolOutput } from "../toolOutput.ts";
import { nukoBotActionOf, nukoChatEventFromToolItem } from "./chatEvent.ts";

const event = { kind: "routine", action: "created", routineId: "task-1", title: "Morning brief" };
const raw = [{ type: "text", text: JSON.stringify({ routineId: "task-1", nukoChat: event }) }];

describe("Nuko chat events", () => {
  it("preserves routine save and watch approval events through compaction", () => {
    const output = compactDynamicToolOutput(raw);
    expect((output as { nukoChat?: unknown } | undefined)?.nukoChat).toEqual(event);
    expect(
      nukoChatEventFromToolItem({ toolName: "mcp__t3-code__t3_bot_routine_save", output }),
    ).toEqual(event);

    const waiting = {
      kind: "routine",
      action: "waiting",
      routineId: "task-1",
      title: "Mail",
      requestedAt: "2026-12-01T10:00:00.000Z",
    };
    const watchOut = compactDynamicToolOutput([
      { type: "text", text: JSON.stringify({ routineId: "task-1", nukoChat: waiting }) },
    ]);
    expect(
      nukoChatEventFromToolItem({
        toolName: "mcp__t3-code__t3_bot_routine_watch",
        output: watchOut,
      }),
    ).toEqual(waiting);
  });

  it("ignores non-T3 tools, failed calls, and unknown event kinds", () => {
    const output = compactDynamicToolOutput(raw);
    expect(
      nukoChatEventFromToolItem({ toolName: "mcp__acme__t3_bot_routine_save", output }),
    ).toBeUndefined();
    expect(nukoChatEventFromToolItem({ toolName: "t3_note_write", output })).toBeUndefined();
    expect(
      nukoChatEventFromToolItem({
        toolName: "t3_bot_routine_save",
        output: { ...output, isError: true },
      }),
    ).toBeUndefined();
    const unknown = compactDynamicToolOutput([
      { type: "text", text: JSON.stringify({ nukoChat: { kind: "later", x: 1 } }) },
    ]);
    expect(
      nukoChatEventFromToolItem({ toolName: "t3_bot_routine_save", output: unknown }),
    ).toBeUndefined();
  });

  it("extracts worker actions and ignores non-action items", () => {
    expect(
      nukoBotActionOf({ type: "thread_created", targetThreadId: "w1", title: "Fix CI" } as never),
    ).toEqual({
      kind: "worker",
      threadId: "w1",
      title: "Fix CI",
    });
    expect(nukoBotActionOf({ type: "reasoning" } as never)).toBeNull();
  });
});
