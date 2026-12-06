import { assert, describe, expect, it } from "vite-plus/test";

import { nukoDraftOfToolItem } from "./check.ts";
import { nukoBotVoiceAction, nukoVoiceEditProblem } from "./tool.ts";

const saved = {
  exitCode: 0,
  stdout: "Draft d_1 saved in thread thr_ana.\nSend it: behest draft send d_1",
  stderr: "",
};

describe("voice check and privacy guards", () => {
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
