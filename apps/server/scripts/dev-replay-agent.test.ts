// oxlint-disable effecttsgo/node-builtin-import -- Reads the replay fixture files straight from disk.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "@effect/vitest";

import { parseReplayTurns, SCENARIOS, streamChunks } from "./dev-replay-agent.ts";

describe("dev replay agent", () => {
  it("offers a plain reply with several seconds of text-only updates and a clean turn end", () => {
    const scenarios: ReadonlyArray<{ id: string; name: string; file: string }> = SCENARIOS;
    const fixture = scenarios.find(({ id }) => id === "plain-reply");
    expect(fixture?.name).toBe("Plain reply");
    if (fixture === undefined) return;
    const recording = NodeFS.readFileSync(new URL(fixture.file, import.meta.url), "utf8");
    const turns = parseReplayTurns(recording);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(
      recording
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      expect.objectContaining({ type: "transcript_start" }),
      {
        type: "expect_outbound",
        frame: { kind: "request", method: "session/prompt", params: "<any>" },
      },
      ...turn.frames.map(({ frame, afterMs }) => ({ type: "emit_inbound", afterMs, frame })),
      {
        type: "emit_inbound",
        frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
      },
    ]);
    const chunks = turn.frames.map(({ frame, afterMs }) => {
      expect([frame.kind, frame.method]).toEqual(["notification", "session/update"]);
      const { update } = frame.params as {
        update: { sessionUpdate: string; content: { type: string; text: string } };
      };
      expect([update.sessionUpdate, update.content.type]).toEqual(["agent_message_chunk", "text"]);
      const text = update.content.text;
      expect(text.trim()).not.toBe("");
      expect(streamChunks(text)).toEqual([text]);
      return { text, afterMs };
    });
    const reply = chunks.map(({ text }) => text).join("");
    expect(reply.split("\n\n").filter((paragraph) => paragraph.trim())).toHaveLength(3);
    expect(reply).not.toContain("```");
    expect(chunks[0]?.afterMs).toBe(240);
    const afterFirst = chunks.slice(1).map(({ afterMs }) => afterMs);
    expect(afterFirst).toEqual(Array.from({ length: 24 }, () => 160));
    expect(afterFirst.reduce<number>((sum, delay) => sum + (delay ?? 0), 0)).toBe(3840);
    expect(turn.stopReason).toBe("end_turn");
  });
});
