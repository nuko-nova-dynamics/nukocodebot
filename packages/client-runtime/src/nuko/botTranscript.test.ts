import { describe, expect, it } from "vite-plus/test";

import { botAvatarReaction } from "../state/botAvatar.ts";
import {
  type NukoBotPresence,
  type NukoBotReplyLine,
  nukoBotPresence,
  nukoBotPresenceActivity,
  nukoBotReplies,
} from "./botTranscript.ts";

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

describe("nukoBotReplies", () => {
  const user = (id: string, runId: string): NukoBotReplyLine => ({
    role: "user",
    id,
    runId,
    text: id,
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

  it("keeps text out that streams, a steer cut off, or the provider calls commentary", () => {
    for (const fields of [
      { streaming: true },
      { status: "interrupted" },
      { phase: "commentary" },
    ]) {
      expect(
        replies([user("ask", "chat"), bot("draft", "chat", fields), user("steer", "chat")])
          .answered,
      ).toEqual([]);
    }
  });

  it("keeps a wake turn's text private until a chat input joins it", () => {
    const wake = [user("ask", "chat"), bot("reply", "chat"), work, bot("note", "wake")];
    expect(replies([...wake, user("join", "wake")])).toEqual({ last: ["reply"], answered: [] });
    expect(replies([...wake, user("join", "wake"), bot("wake-reply", "wake")]).last).toEqual([
      "reply",
      "wake-reply",
    ]);
    // A question card the user answered, folded into its row, joins the turn where it sits.
    const card: NukoBotReplyLine = { role: "work", answeredRunId: "wake" };
    expect(replies([...wake, card, bot("card-reply", "wake"), user("join", "wake")])).toEqual({
      last: ["reply", "card-reply"],
      answered: ["card-reply"],
    });
    // Without the turn's start loaded, its text is shown as before.
    expect(replies([bot("note", "wake"), user("join", "wake")]).last).toEqual(["note"]);
  });
});
