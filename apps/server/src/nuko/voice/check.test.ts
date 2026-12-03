import { describe, expect, it } from "vite-plus/test";

import { nukoDraftOfToolItem, voiceCheckRunText, VOICE_REPLIES_NEED_CLAUDE } from "./check.ts";

const saved = {
  exitCode: 0,
  stdout: "Draft d_1 saved in thread thr_ana.\nSend it: behest draft send d_1",
  stderr: "",
};

describe("nukoDraftOfToolItem", () => {
  it("reads a draft from args, from a one-line command, and from stdin", () => {
    expect(
      nukoDraftOfToolItem({
        toolName: "mcp__behest__postmaster",
        input: { args: ["draft", "create", "--thread", "thr_ana", "--text", "Friday works."] },
        output: saved,
      }),
    ).toEqual({ thread: "thr_ana", text: "Friday works." });
    expect(
      nukoDraftOfToolItem({
        toolName: "postmaster",
        input: { command: `draft create --thread thr_ana --text "Thanks, Ana. Friday works."` },
        output: saved,
      }),
    ).toEqual({ thread: "thr_ana", text: "Thanks, Ana. Friday works." });
    expect(
      nukoDraftOfToolItem({
        toolName: "postmaster",
        input: { args: ["draft", "create", "--text", "-"], stdin: "Line one.\nLine two." },
        output: saved,
      }),
    ).toEqual({ thread: "thr_ana", text: "Line one.\nLine two." });
  });

  it("reads --text=, a behest-prefixed command and --json output", () => {
    expect(
      nukoDraftOfToolItem({
        toolName: "postmaster",
        input: { args: ["behest", "draft", "create", "--json", "--text=Friday works."] },
        output: {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "executed",
            result: { draftId: "d_2", threadId: "thr_ben" },
          }),
          stderr: "",
        },
      }),
    ).toEqual({ thread: "thr_ben", text: "Friday works." });
    expect(
      nukoDraftOfToolItem({
        toolName: "postmaster",
        input: { args: ["draft", "create", "--json", "--text", "Hi"] },
        output: {
          exitCode: 3,
          stdout: JSON.stringify({ status: "held", result: null }),
          stderr: "",
        },
      }),
    ).toBeNull();
  });

  it("reads the thread from Behest's result as Claude records it", () => {
    const stdout = "Draft d_1 saved in thread thr_ana.\nSend it: behest draft send d_1\n";
    const text = `exit code: 0 (ok)\n--- stdout\n${stdout.trimEnd()}`;
    const input = { args: ["draft", "create", "--thread", "thr_ana", "--text", "Friday works."] };
    for (const output of [
      { content: text, _meta: {}, structuredContent: { exitCode: 0, stdout, stderr: "" } },
      { content: text },
      { content: [{ type: "text", text }] },
      [{ type: "text", text }],
    ]) {
      expect(nukoDraftOfToolItem({ toolName: "mcp__behest__postmaster", input, output })).toEqual({
        thread: "thr_ana",
        text: "Friday works.",
      });
    }
    expect(
      nukoDraftOfToolItem({
        toolName: "mcp__behest__postmaster",
        input,
        output: { content: "exit code: 3 (held)\n--- stderr\nheld for approval" },
      }),
    ).toBeNull();
    const json = JSON.stringify({
      status: "executed",
      result: { draftId: "d_1", threadId: "thr_ana" },
    });
    expect(
      nukoDraftOfToolItem({
        toolName: "mcp__behest__postmaster",
        input: { args: [...input.args, "--json"] },
        output: { content: `exit code: 0 (ok)\n--- stdout\n${json}` },
      }),
    ).toEqual({ thread: "thr_ana", text: "Friday works." });
  });

  it("ignores reads, sends and other tools", () => {
    expect(
      nukoDraftOfToolItem({
        toolName: "postmaster",
        input: { args: ["threads", "read", "thr_ana"] },
        output: saved,
      }),
    ).toBeNull();
    expect(
      nukoDraftOfToolItem({
        toolName: "Bash",
        input: { command: "draft create --text hi" },
        output: saved,
      }),
    ).toBeNull();
    expect(
      nukoDraftOfToolItem({
        toolName: "postmaster",
        input: { args: ["draft", "create", "--text", "hi"] },
        output: { exitCode: 3, stdout: "", stderr: "held for approval" },
      }),
    ).toBeNull();
  });
});

describe("voiceCheckRunText", () => {
  it("gives the run the profile and the server-read pairs, and no mail tool", () => {
    const text = voiceCheckRunText({
      voice: "# Julio's voice\n\n## English\n- Short and plain.",
      replies: {
        pairs: [
          {
            bot: "Nico",
            thread: "thr_ana",
            draftAt: "2026-12-01T10:00:00.000Z",
            draft: "Dear Ana,\nThank you.",
            sent: "Ana, thanks!",
          },
        ],
        skipped: { unsent: 2, unchanged: 1, ambiguous: 0 },
        gap: null,
      },
    });
    expect(text).toContain(
      "- Nico, draft at 2026-12-01T10:00:00.000Z, thread thr_ana\n  Draft:\n    Dear Ana,\n    Thank you.\n  Julio sent:\n    Ana, thanks!",
    );
    expect(text).toContain("at least two pairs");
    expect(text).toContain("You have no mail tool and need none.");
    expect(text).toContain("Drafts left out: 2 never sent, 1 sent unchanged.");
    expect(text).toContain("- Short and plain.");
  });

  it("has a run with nothing to compare report the gap, not NOTHING TO REPORT", () => {
    for (const [replies, why] of [
      [VOICE_REPLIES_NEED_CLAUDE, "mail is read only when the voice check runs on a Claude model"],
      [
        {
          pairs: [],
          skipped: { unsent: 0, unchanged: 0, ambiguous: 0 },
          gap: "Behest could not be read.",
        },
        "Behest could not be read",
      ],
    ] as const) {
      const text = voiceCheckRunText({ voice: "- Short.", replies });
      expect(text).toContain(`Gap: the voice check did not run this week (${why}`);
      expect(text).not.toContain("NOTHING TO REPORT");
      expect(text).not.toContain("- Short.");
    }
    // No drafts this week is not a gap: nothing to report.
    const quiet = voiceCheckRunText({
      voice: "- Short.",
      replies: { pairs: [], skipped: { unsent: 0, unchanged: 0, ambiguous: 0 }, gap: null },
    });
    expect(quiet).toContain("Pairs this week: none.");
    expect(quiet).toContain("NOTHING TO REPORT");
  });
});
