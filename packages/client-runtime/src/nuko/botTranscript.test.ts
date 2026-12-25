import { describe, expect, it } from "vite-plus/test";

import { botAvatarReaction } from "../state/botAvatar.ts";
import {
  nukoBotPresence,
  nukoBotPresenceActivity,
  nukoBotStepOf,
  nukoPresenceWaitingOnBots,
  nukoSameBotPresence,
} from "./botTranscript.ts";

describe("nukoBotStepOf", () => {
  it("maps Nuko tool calls to short phrases with icon and rawTool, dropping raw details", () => {
    const step = nukoBotStepOf("step-1", {
      id: "step-1",
      createdAt: "2026-12-09T17:00:00.000Z",
      label: "mcp__t3-code__t3_bot_message",
      toolTitle: "mcp__t3-code__t3_bot_message",
      detail: "sensitive body text",
      tone: "tool",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "inProgress",
      structuredPayload: {
        type: "dynamic_tool",
        toolName: "mcp__t3-code__t3_bot_message",
        input: { bot: "Scout", message: "secret message" },
      } as never,
    });
    expect(step).toEqual({
      id: "step-1",
      label: "Messaging Scout",
      icon: "message",
      rawTool: "mcp__t3-code__t3_bot_message",
      state: "running",
    });
  });
});

describe("nukoBotPresence", () => {
  it("carries the current tool's icon and rawTool when no progress prose overrides it", () => {
    const working = nukoBotPresence({
      running: true,
      awaitingUser: false,
      replying: false,
      progressLine: "",
      tools: [
        {
          id: "pr",
          label: "Reading PR #512",
          icon: "pr",
          rawTool: "mcp__t3-code__pull_request_read",
          state: "running",
        },
      ],
    });
    expect(working).toEqual({
      kind: "working",
      action: "Reading PR #512",
      icon: "pr",
      rawTool: "mcp__t3-code__pull_request_read",
    });
    expect(
      nukoSameBotPresence(working, {
        kind: "working",
        action: "Reading PR #512",
        icon: "mail",
        rawTool: "mcp__t3-code__pull_request_read",
      }),
    ).toBe(false);
  });

  it("prefers a running mapped tool over prior narration, and falls back to narration once done", () => {
    const running = nukoBotPresence({
      running: true,
      awaitingUser: false,
      replying: false,
      progressLine: "Let me check that PR for you.",
      tools: [
        {
          id: "pr",
          label: "Reading PR #512",
          icon: "pr",
          rawTool: "mcp__t3-code__pull_request_read",
          state: "running",
        },
      ],
    });
    expect(running).toEqual({
      kind: "working",
      action: "Reading PR #512",
      icon: "pr",
      rawTool: "mcp__t3-code__pull_request_read",
    });

    const between = nukoBotPresence({
      running: true,
      awaitingUser: false,
      replying: true,
      progressLine: "PR #512 looks clean.",
      tools: [
        {
          id: "pr",
          label: "Reading PR #512",
          icon: "pr",
          rawTool: "mcp__t3-code__pull_request_read",
          state: "done",
        },
      ],
    });
    expect(between).toEqual({
      kind: "working",
      action: "PR #512 looks clean.",
    });
  });

  it("names a running tool by its label when the progress line cleans up empty", () => {
    expect(
      nukoBotPresence({
        running: true,
        awaitingUser: false,
        replying: false,
        progressLine: "",
        tools: [{ id: "read", label: "Read file", state: "running" }],
      }),
    ).toEqual({ kind: "working", action: "Read file" });
  });

  it("keeps the action while the Bot narrates between tool calls, instead of typing", () => {
    expect(
      nukoBotPresence({
        running: true,
        awaitingUser: false,
        replying: true,
        progressLine: "Checking your inboxes now.",
        tools: [{ id: "read", label: "Read mail", state: "done" }],
      }),
    ).toEqual({ kind: "working", action: "Checking your inboxes now." });
  });

  it("shows a failed turn as blocked, so it does not celebrate", () => {
    const failed = nukoBotPresence({
      running: false,
      failed: true,
      awaitingUser: false,
      replying: false,
      progressLine: undefined,
      tools: [],
    });
    expect(failed).toEqual({ kind: "blocked" });
    expect(
      botAvatarReaction(
        nukoBotPresenceActivity({ kind: "working", action: "Read" }),
        nukoBotPresenceActivity(failed),
      ),
    ).toBe("blocked");
  });
});

describe("nukoPresenceWaitingOnBots", () => {
  const idle = { kind: "idle" } as const;
  const line = (...names: ReadonlyArray<string>) =>
    nukoPresenceWaitingOnBots(
      idle,
      names.map((name) => ({ name })),
    );

  it("names whom a Bot at rest waits for", () => {
    expect(line()).toBe(idle);
    expect(line("Studio")).toMatchObject({ action: "Waiting on Studio" });
    expect(line("Studio", "Hall")).toMatchObject({ action: "Waiting on Studio and Hall" });
    expect(line("Studio", "Hall", "Guide")).toMatchObject({
      action: "Waiting on Studio and 2 others",
    });
  });

  it("keeps what matters more: its own work, the user's turn, a failure", () => {
    for (const presence of [
      { kind: "thinking" },
      { kind: "waiting" },
      { kind: "blocked" },
    ] as const)
      expect(nukoPresenceWaitingOnBots(presence, [{ name: "Studio" }])).toBe(presence);
  });

  it("celebrates only once the last answer is in", () => {
    const activity = nukoBotPresenceActivity(line("Studio"));
    expect(botAvatarReaction("working", activity)).not.toBe("done");
    expect(botAvatarReaction(activity, "idle")).toBe("done");
  });
});
