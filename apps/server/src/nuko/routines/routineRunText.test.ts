import { assert, it } from "@effect/vitest";

import { classifyRoutineRun, routineRunText, withModelFallback } from "./routineRunText.ts";

it("classifies NOTHING TO REPORT only as an unindented standalone final line outside code/HTML/quotes", () => {
  assert.deepStrictEqual(
    classifyRoutineRun({ outcome: "completed", finalReply: "Checked 4 PRs.\n\nNOTHING TO REPORT" }),
    { kind: "nothing", text: "Checked 4 PRs." },
  );
  assert.deepStrictEqual(classifyRoutineRun({ outcome: "failed", finalReply: null }), {
    kind: "failed",
    text: "The run's turn failed.",
  });

  const cases: ReadonlyArray<readonly [string | null, "nothing" | "attention"]> = [
    ["NOTHING TO REPORT\n", "nothing"],
    ["NOTHING TO REPORT  \n", "nothing"],
    ["- Logs:\n\n  ```text\n  all quiet\n    ```\n\nNOTHING TO REPORT", "nothing"],
    ["> Logs:\n> ~~~text\n> all quiet\n> ~~~\n\nNOTHING TO REPORT", "nothing"],
    ["<pre>\nlog\n    ```\n</pre>\nNOTHING TO REPORT", "nothing"],
    ["    ```text\n    log output\n\nNOTHING TO REPORT", "nothing"],
    ["**NOTHING TO REPORT**", "attention"],
    ["NOTHING TO REPORT.", "attention"],
    ["Nothing to report", "attention"],
    ["> NOTHING TO REPORT", "attention"],
    ["- > Logs: all quiet\nNOTHING TO REPORT", "attention"],
    ["> Logs: all quiet\n\n1. Done: no errors.\nNOTHING TO REPORT", "nothing"],
    ["```text\nlog\n\n1. Done: no errors.\nNOTHING TO REPORT", "attention"],
    ["The deploy failed.\n```\nNOTHING TO REPORT", "attention"],
    ["Logs:\n\n  ```text\n  all quiet\n    ```\n\nNOTHING TO REPORT", "attention"],
    ["<pre>\nlog\n    ```\nNOTHING TO REPORT", "attention"],
    ["<!--\nlog\n    ~~~\nNOTHING TO REPORT", "attention"],
    ["    NOTHING TO REPORT\n", "attention"],
    ["  NOTHING TO REPORT", "attention"],
    [null, "attention"],
  ];

  for (const [finalReply, expected] of cases) {
    assert.strictEqual(
      classifyRoutineRun({ outcome: "completed", finalReply }).kind,
      expected,
      JSON.stringify(finalReply),
    );
  }
});

it("keeps the line saying a routine's model was gone, even when the run failed first", () => {
  const line =
    "This routine's model, claude-sonnet-4-5, is no longer offered, so this run used the Bot's model, Claude Opus 5.5.";
  const text = routineRunText({
    botName: "Scout",
    title: "Status",
    prompt: "Check status.",
    modelFallback: line,
  });
  const failed = classifyRoutineRun({ outcome: "failed", finalReply: null });
  assert.equal(withModelFallback(failed, text).text, `${line}\n${failed.text}`);
  const said = { kind: "attention" as const, text: `${line}\nAll good.` };
  assert.deepEqual(withModelFallback(said, text), said);
  assert.deepEqual(
    withModelFallback(failed, routineRunText({ botName: "S", title: line, prompt: line })),
    failed,
  );
  const own =
    "This routine's model, muse-ember-1.1-free, is no longer offered, so this run used its fallback model, DeepSeek V4.1 Flash.";
  const ownText = routineRunText({ botName: "S", title: "T", prompt: "P", modelFallback: own });
  assert.equal(withModelFallback(failed, ownText).text, `${own}\n${failed.text}`);
});
