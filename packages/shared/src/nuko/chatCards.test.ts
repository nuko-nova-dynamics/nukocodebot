import { describe, expect, it } from "vite-plus/test";

import { nukoKeyedLines, nukoMemorySaveView } from "./chatCards.ts";

const save = { saveId: "s1", removed: [], kept: [] } as const;

describe("Nuko chat cards", () => {
  it("offers Undo, then says what Undo removed and what it kept", () => {
    expect(nukoMemorySaveView(undefined)).toEqual({ outcome: null, button: null });
    expect(nukoMemorySaveView({ ...save, status: "saved" })).toEqual({
      outcome: null,
      button: "undo",
    });
    expect(nukoMemorySaveView({ ...save, status: "removed", removed: ["hindsight"] })).toEqual({
      outcome: { kind: "removed" },
      button: null,
    });
    expect(
      nukoMemorySaveView({
        ...save,
        status: "partly_removed",
        removed: ["hindsight", "honcho"],
        kept: [{ engine: "graphiti", reason: "down" }],
      }),
    ).toEqual({
      outcome: { kind: "partly_removed", removed: "Hindsight, Honcho", kept: "Graphiti: down" },
      button: "retry",
    });
    expect(
      nukoMemorySaveView({
        ...save,
        status: "saved",
        kept: [{ engine: "hindsight", reason: "timed out" }],
      }),
    ).toEqual({ outcome: { kind: "not_removed", kept: "Hindsight: timed out" }, button: "retry" });
  });

  it("keys repeated lines apart", () => {
    expect(nukoKeyedLines("added", ["a", "b", "a"]).map((line) => line.key)).toEqual([
      "added:1:a",
      "added:1:b",
      "added:2:a",
    ]);
  });
});
