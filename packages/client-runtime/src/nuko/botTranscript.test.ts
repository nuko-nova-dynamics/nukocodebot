import { describe, expect, it } from "vite-plus/test";

import { botAvatarReaction } from "../state/botAvatar.ts";
import { type NukoBotPresence, nukoBotPresence, nukoBotPresenceActivity } from "./botTranscript.ts";

describe("nukoBotPresenceActivity", () => {
  it("celebrates when the turn ends, not when the reply starts streaming", () => {
    const turn: NukoBotPresence[] = [{ kind: "thinking" }, { kind: "typing" }, { kind: "idle" }];
    const reactions = turn
      .slice(1)
      .map((presence, index) =>
        botAvatarReaction(nukoBotPresenceActivity(turn[index]!), nukoBotPresenceActivity(presence)),
      );
    expect(reactions).toEqual([null, "done"]);
  });
});

describe("nukoBotPresence", () => {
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
