import { describe, expect, it } from "vite-plus/test";

import { botAvatarReaction } from "../state/botAvatar.ts";
import {
  type NukoBotReplyLine,
  nukoBotPresence,
  nukoBotPresenceActivity,
  nukoBotProgressLine,
  nukoBotReplies,
  nukoBotStepOf,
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

describe("nukoBotProgressLine", () => {
  it("never sends a streaming reply back to the finished tool's label", () => {
    const reply = [
      "## Done",
      "",
      "I added `clamp` next to `sum` and the tests pass.",
      "",
      "```ts",
      "clamp(12, 0, 10); // 10",
      "```",
      "",
      "| Step | Tool | Result |",
      "| --- | --- | --- |",
      "| Test | `execute` | 12 passed |",
    ].join("\n");
    const earlier = { role: "assistant", runId: "run-1", text: "I will add a `clamp` helper." };
    const actions = new Set<string>();
    for (let length = 1; length <= reply.length; length += 1) {
      const presence = nukoBotPresence({
        running: true,
        awaitingUser: false,
        replying: true,
        progressLine: nukoBotProgressLine(
          [earlier, { role: "assistant", runId: "run-1", text: reply.slice(0, length) }],
          "run-1",
        ),
        tools: [{ id: "test", label: "Ran command", icon: "tool", state: "done" }],
      });
      if (presence.kind === "working") actions.add(presence.action);
    }
    expect(actions.has("Ran command")).toBe(false);
    expect(actions.has("clamp(12, 0, 10); // 10")).toBe(true);
  });

  it("reads past a closing code fence to the reply's last readable line", () => {
    expect(
      nukoBotProgressLine(
        [
          {
            role: "assistant",
            runId: "run-1",
            text: "See [the docs](https://x.test):\n```\nok\n```",
          },
        ],
        "run-1",
      ),
    ).toBe("ok");
  });

  it("ignores text from before the user's latest message", () => {
    expect(
      nukoBotProgressLine(
        [
          { role: "assistant", runId: "run-1", text: "Earlier answer" },
          { role: "user", runId: "run-1", text: "And now?" },
          { role: "assistant", runId: "run-1", text: "```" },
        ],
        "run-1",
      ),
    ).toBeUndefined();
    expect(
      nukoBotProgressLine(
        [
          { role: "assistant", runId: "run-1", text: "Earlier answer" },
          { role: "user", runId: null, text: "A steer the server has not placed yet" },
        ],
        "run-1",
      ),
    ).toBeUndefined();
  });
});

describe("nukoBotReplies", () => {
  const user = (id: string, runId: string, inputIntent?: string): NukoBotReplyLine => ({
    role: "user",
    id,
    runId,
    text: id,
    inputIntent,
  });
  const bot = (id: string, runId: string, fields: Partial<NukoBotReplyLine> = {}) =>
    ({ role: "assistant", id, runId, text: id, ...fields }) as NukoBotReplyLine;
  const work: NukoBotReplyLine = { role: "work" };
  const chat = new Set(["ask", "steer", "join"]);
  const replies = (lines: ReadonlyArray<NukoBotReplyLine>) => {
    const { last, answered } = nukoBotReplies(lines, chat);
    return { last: [...last], answered: [...answered] };
  };

  it("keeps an answer the user's next message joined the turn after (#308)", () => {
    expect(
      replies([
        user("ask", "chat"),
        bot("narration", "chat"),
        work,
        user("steer", "chat"),
        bot("answer", "chat"),
        user("join", "chat"),
        work,
        bot("reply", "chat"),
      ]),
    ).toEqual({ last: ["reply"], answered: ["answer"] });
  });

  it("keeps text out that streams, a steer cut off, or the provider calls commentary or async", () => {
    for (const fields of [
      { streaming: true },
      { status: "interrupted" },
      { phase: "commentary" },
      { phase: "final_answer", delivery: "async" },
    ]) {
      expect(
        replies([user("ask", "chat"), bot("draft", "chat", fields), user("steer", "chat")])
          .answered,
      ).toEqual([]);
    }
  });

  it("finds answers only in a turn that a loaded chat message started (#318)", () => {
    const steer = user("steer", "chat", "steer");
    // A wake turn the user joined, and turns whose start is above the loaded lines.
    expect(
      replies([work, bot("note", "wake"), user("join", "wake"), bot("wake-reply", "wake")])
        .answered,
    ).toEqual([]);
    expect(replies([bot("answer", "chat"), steer, bot("reply", "chat")]).answered).toEqual([]);
    expect(replies([steer, bot("answer", "chat"), user("join", "chat")]).answered).toEqual([]);
  });
});
