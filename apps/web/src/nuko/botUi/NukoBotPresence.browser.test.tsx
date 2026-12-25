import { nukoBotPresence, nukoBotStepOf } from "@t3tools/client-runtime/nuko/bot-transcript";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { NukoBotPresenceRow } from "./NukoBotPresence";

describe("NukoBotPresenceRow", () => {
  it("renders short tool status phrases and keeps raw tool names behind expand", async () => {
    const steps = [
      nukoBotStepOf("s1", {
        id: "s1",
        createdAt: "2026-12-09T17:00:00.000Z",
        label: "mcp__behest__postmaster",
        toolTitle: "mcp__behest__postmaster",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "mcp__behest__postmaster",
          input: { args: ["behest", "draft", "create", "--text=Private mail body"] },
        } as never,
      })!,
      nukoBotStepOf("s2", {
        id: "s2",
        createdAt: "2026-12-09T17:00:05.000Z",
        label: "mcp__t3-code__pull_request_read",
        toolTitle: "mcp__t3-code__pull_request_read",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "mcp__t3-code__pull_request_read",
          input: { number: 512 },
        } as never,
      })!,
      nukoBotStepOf("s3", {
        id: "s3",
        createdAt: "2026-12-09T17:00:10.000Z",
        label: "mcp__t3-code__preview_open",
        toolTitle: "mcp__t3-code__preview_open",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "mcp__t3-code__preview_open",
          input: { url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/512" },
        } as never,
      })!,
      nukoBotStepOf("s4", {
        id: "s4",
        createdAt: "2026-12-09T17:00:15.000Z",
        label: "mcp__t3-code__t3_bot_message",
        toolTitle: "mcp__t3-code__t3_bot_message",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "inProgress",
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "mcp__t3-code__t3_bot_message",
          input: { bot: "Scout", message: "Check CI" },
        } as never,
      })!,
    ];

    const presence = nukoBotPresence({
      running: true,
      awaitingUser: false,
      replying: false,
      progressLine: undefined,
      tools: steps,
    });

    await using screen = await render(
      <NukoBotPresenceRow
        threadId={ThreadId.make("bot-nico")}
        avatar={null}
        presence={presence}
        steps={steps}
      />,
    );

    const collapsedText = screen.container.textContent ?? "";
    expect(collapsedText).toContain("Messaging Scout");
    expect(collapsedText).toContain("4 steps");
    expect(collapsedText).not.toContain("mcp__t3-code__t3_bot_message");
    expect(collapsedText).not.toContain("Private mail body");

    const toggle = screen.container.querySelector("button[aria-expanded]");
    expect(toggle).not.toBeNull();
    (toggle as HTMLButtonElement).click();

    await vi.waitFor(() => {
      const expandedText = screen.container.textContent ?? "";
      expect(expandedText).toContain("Drafting a reply");
      expect(expandedText).toContain("Reading PR #512");
      expect(expandedText).toContain("Opening github.com");
      expect(expandedText).toContain("Messaging Scout");
      expect(expandedText).toContain("mcp__t3-code__pull_request_read");
      expect(expandedText).not.toContain("Private mail body");
    });
  });

  it("shows Waiting for you when the Bot waits on the user", async () => {
    await using screen = await render(
      <NukoBotPresenceRow
        threadId={ThreadId.make("bot-nico")}
        avatar={null}
        presence={{ kind: "waiting" }}
        steps={undefined}
      />,
    );
    expect(screen.container.textContent ?? "").toContain("Waiting for you");
  });
});
