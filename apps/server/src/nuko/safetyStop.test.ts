import { assert, it } from "@effect/vitest";

import { nukoContinueText, nukoSafetyCut, type NukoSafetyCut } from "./safetyStop.ts";
import {
  answered,
  attached,
  boundary,
  called,
  refusal,
  returned,
  said,
  transcript,
  type Entry,
} from "./safetyStop.testkit.ts";

const queued = (uuid: string, commandMode: string) =>
  attached(uuid, { type: "queued_command", commandMode });
const partial = answered("partial", { type: "text", text: "Partial" }, "partial", "refusal");
const summary = said("summary", { isCompactSummary: true });

const cases: ReadonlyArray<{ name: string; entries: ReadonlyArray<Entry>; cut: NukoSafetyCut }> = [
  {
    name: "a prompt is cut out whole",
    entries: transcript(said("one"), answered("a", {}), attached("tip"), said("two"), ...refusal()),
    cut: { after: "message", at: "tip", tools: [], droppedMessage: false },
  },
  {
    name: "a reply refused partway is not an answer",
    entries: transcript(said("one"), answered("a", {}), said("two"), partial, ...refusal()),
    cut: { after: "message", at: "a", tools: [], droppedMessage: false },
  },
  {
    name: "parallel calls go together, though their results sit on side branches",
    entries: transcript(
      said("one"),
      attached("tip"),
      called("p0", "Bash", "call"),
      called("p1", "Write", "call", { file_path: "/a.md" }),
      called("p2", "Read", "call"),
      returned("r2", "p2"),
      returned("r0", "p0", { parentUuid: "p0" }),
      returned("r1", "p1", { parentUuid: "p1" }),
      ...refusal(),
    ),
    cut: {
      after: "tool",
      at: "tip",
      tools: ["Bash", "Write /a.md", "Read"],
      droppedMessage: false,
    },
  },
  {
    name: "a message that joined the step is reported, a background report is not",
    entries: transcript(
      said("one"),
      called("c", "Bash"),
      returned("r", "c"),
      queued("steer", "prompt"),
      queued("report", "task-notification"),
      ...refusal(),
    ),
    cut: { after: "tool", at: "one", tools: ["Bash"], droppedMessage: true },
  },
  {
    name: "after a compaction the cut keeps what hangs off the entry before the call",
    entries: transcript(
      said("old"),
      boundary,
      summary,
      attached("tip"),
      called("c", "Bash"),
      returned("r", "c"),
      ...refusal(),
    ),
    cut: { after: "tool", at: "tip", tools: ["Bash"], droppedMessage: false },
  },
  {
    name: "nothing is safe when the summary itself is stopped",
    entries: transcript(said("old"), boundary, summary, attached("tip"), ...refusal()),
    cut: { after: "message", at: undefined, tools: [], droppedMessage: false },
  },
  {
    name: "an abandoned branch and a subagent's entries do not count",
    entries: transcript(
      said("one"),
      answered("a", {}),
      called("gone", "Bash"),
      returned("gone-result", "gone"),
      ...refusal("gone-refusal"),
      said("two", { parentUuid: "a" }),
      ...refusal(),
      answered("side", {}),
    ).map((entry) => (entry.uuid === "side" ? { ...entry, isSidechain: true } : entry)),
    cut: { after: "message", at: "a", tools: [], droppedMessage: false },
  },
  {
    name: "a file without the stop has no cut",
    entries: transcript(said("one"), called("c", "Bash"), returned("r", "c")),
    cut: { after: "message", at: undefined, tools: [], droppedMessage: false },
  },
];

it.each(cases)("$name", ({ entries, cut }) => {
  assert.deepEqual(nukoSafetyCut(entries), cut);
});

it.each(["message", "tool"] as const)("says background work ended, after a stopped %s", (after) => {
  const cut = { after, at: "tip", tools: ["Bash"], droppedMessage: false };
  assert.include(nukoContinueText(cut, false, true, undefined), "start again what you still need");
  assert.notInclude(nukoContinueText(cut, false, false, undefined), "Background commands");
});
