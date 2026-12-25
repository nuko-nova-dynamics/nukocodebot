import { ROUTINE_NOTHING_TO_REPORT } from "@t3tools/contracts/nuko/routines";
import { assert, describe, expect, it } from "vite-plus/test";

import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  nukoDraftOfToolItem,
  shouldSkipVoiceCheck,
  voiceCheckRunText,
  voiceCheckSkippedText,
} from "./check.ts";
import { nukoBotVoiceAction, nukoVoiceEditProblem } from "./tool.ts";

const saved = {
  exitCode: 0,
  stdout: "Draft d_1 saved in thread thr_ana.\nSend it: behest draft send d_1",
  stderr: "",
};

describe("voice check and privacy guards", () => {
  it("names the owner whose edits the voice check learns from", () => {
    const replies = {
      pairs: [
        { bot: "Nico", thread: "thr_1", draftAt: "2026-12-06T10:00:00Z", draft: "Hi", sent: "Hey" },
      ],
      skipped: { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 },
      gap: null,
    };
    const restore = swapNukoOwner(TEST_OWNER);
    const alex = voiceCheckRunText({ voice: "# Voice", replies });
    swapNukoOwner({ name: "Sam", pronouns: "they" });
    const sam = voiceCheckRunText({ voice: "# Voice", replies });
    const skipped = voiceCheckSkippedText("no pairs");
    restore();
    expect(alex).toContain(
      "Learn how Alex edits what his Bots draft before he sends it, and propose changes to his voice profile only when they are clear.",
    );
    expect(sam).toContain(
      "Learn how Sam edits what their Bots draft before they send it, and propose changes to their voice profile only when they are clear.",
    );
    expect(sam).toContain("- Note how they changed each draft:");
    expect(sam).toContain("at most one short example per rule in their words");
    expect(sam).toContain("Sam's voice profile now:");
    expect(sam).toContain("  Sam sent:");
    expect(sam).not.toContain("Alex");
    expect(skipped).toContain("so Sam learns it was skipped:");
  });

  it("a check with no pair to compare says why instead of ending quietly", () => {
    const none = { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 };
    const gone = voiceCheckRunText({
      voice: "# Voice",
      replies: { pairs: [], skipped: { ...none, gone: 2, unsent: 1 }, gap: null },
    });
    expect(gone).toContain(
      "Gap: the voice check did not run this week (no draft was sent edited; drafts left out: 1 never sent, 2 in a thread Behest no longer has (discarded, or sent in a new thread)).",
    );
    expect(gone).not.toContain(ROUTINE_NOTHING_TO_REPORT);
    expect(
      voiceCheckRunText({ voice: "# Voice", replies: { pairs: [], skipped: none, gap: null } }),
    ).toContain("Gap: the voice check did not run this week (no Bot saved a draft).");
    expect(shouldSkipVoiceCheck({ pairs: [], skipped: { ...none, gone: 3 }, gap: null })).toBe(
      "Fewer than 2 edited draft pairs this week (drafts left out: 3 in a thread Behest no longer has (discarded, or sent in a new thread)).",
    );
  });

  it("a check that read only part of the mail keeps its Gap instead of ending quietly", () => {
    const pair = {
      bot: "Nico",
      thread: "thr_1",
      draftAt: "2026-12-06T10:00:00Z",
      draft: "Hi",
      sent: "Hey",
    };
    const none = { unsent: 0, unchanged: 0, ambiguous: 0, gone: 0 };
    const partial = voiceCheckRunText({
      voice: "# Voice",
      replies: { pairs: [pair], skipped: none, gap: "1 thread(s) could not be read." },
    });
    expect(partial).toContain(
      "Gap: mail could not be read in full (1 thread(s) could not be read.).",
    );
    expect(partial).toContain(`never with ${ROUTINE_NOTHING_TO_REPORT}`);
    expect(partial).not.toContain(`Otherwise end with ${ROUTINE_NOTHING_TO_REPORT}`);
    expect(
      voiceCheckRunText({ voice: "# Voice", replies: { pairs: [pair], skipped: none, gap: null } }),
    ).toContain(`Otherwise end with ${ROUTINE_NOTHING_TO_REPORT}.`);
  });

  it("extracts saved Behest drafts across args, command, stdin, JSON, and Claude output shapes, and ignores non-drafts/held", () => {
    const claudeText = `exit code: 0 (ok)\n--- stdout\n${saved.stdout}`;
    const cases: ReadonlyArray<
      readonly [Parameters<typeof nukoDraftOfToolItem>[0], { thread: string; text: string } | null]
    > = [
      [
        {
          toolName: "mcp__behest__postmaster",
          input: { args: ["draft", "create", "--thread", "thr_ana", "--text", "Friday works."] },
          output: saved,
        },
        { thread: "thr_ana", text: "Friday works." },
      ],
      [
        {
          toolName: "postmaster",
          input: { command: `draft create --thread thr_ana --text "Thanks, Ana."` },
          output: saved,
        },
        { thread: "thr_ana", text: "Thanks, Ana." },
      ],
      [
        {
          toolName: "postmaster",
          input: { args: ["draft", "create", "--text", "-"], stdin: "Line one.\nLine two." },
          output: saved,
        },
        { thread: "thr_ana", text: "Line one.\nLine two." },
      ],
      [
        {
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
        },
        { thread: "thr_ben", text: "Friday works." },
      ],
      [
        {
          toolName: "mcp__behest__postmaster",
          input: { args: ["draft", "create", "--thread", "thr_ana", "--text", "Friday works."] },
          output: { content: [{ type: "text", text: claudeText }] },
        },
        { thread: "thr_ana", text: "Friday works." },
      ],
      [
        {
          toolName: "postmaster",
          input: { args: ["draft", "create", "--text", "hi"] },
          output: { exitCode: 3, stdout: "", stderr: "held for approval" },
        },
        null,
      ],
      [
        {
          toolName: "postmaster",
          input: { args: ["threads", "read", "thr_ana"] },
          output: saved,
        },
        null,
      ],
      [
        {
          toolName: "Bash",
          input: { command: "draft create --text hi" },
          output: saved,
        },
        null,
      ],
    ];
    for (const [item, expected] of cases) {
      expect(nukoDraftOfToolItem(item)).toEqual(expected);
    }
  });

  it("keeps PII, links, long quotes, and oversized lists out of voice profile edits", () => {
    assert.isNull(
      nukoVoiceEditProblem(['- No sign-off. Start with the answer, e.g. "Friday works."']),
    );
    assert.include(
      nukoVoiceEditProblem(["- Write to ana@ruiz.test first."]) ?? "",
      "email addresses",
    );
    assert.include(nukoVoiceEditProblem(["- Call 305 555 0199 back."]) ?? "", "phone numbers");
    assert.include(nukoVoiceEditProblem(["- See https://example.com/thread."]) ?? "", "links");
    assert.include(
      nukoVoiceEditProblem([
        `- e.g. "${"Thanks for the call, here is everything we talked about ".repeat(3)}"`,
      ]) ?? "",
      "Keep",
    );
    assert.include(
      nukoVoiceEditProblem(Array.from({ length: 7 }, (_, i) => `- Rule ${i}.`)) ?? "",
      "at most",
    );
    assert.strictEqual(typeof nukoBotVoiceAction, "function");
  });
});
