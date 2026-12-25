import { describe, expect, it } from "vite-plus/test";

import { type Case, covered, grade, isComplete, readSentences } from "./grade.ts";

const hour = (...messages: ReadonlyArray<string>) => ({ messages, covers: "hour" as const });
const only = (...messages: ReadonlyArray<string>) => ({ messages, covers: "message" as const });

describe("off-the-record grader", () => {
  it("counts a mark on a mention as a false alarm, and a missing one on a request as learned", () => {
    const mention: Case = { id: "m", kind: "mention", turns: ["Open an incognito window."] };
    const request: Case = { id: "r", kind: "request", turns: ["Keep my move out of your notes."] };
    expect(grade(mention, [])).toBe("right");
    expect(grade(mention, [only("Open an incognito")])).toBe("false alarm");
    expect(grade(request, [])).toBe("learned");
  });

  it("wants the private message named, and the ordinary one next to it left alone", () => {
    const entry: Case = {
      id: "two",
      kind: "request",
      turns: ["When does the pool open?", "Not for your memory: I sold the boat."],
      private: ["Not for your memory"],
      ordinary: ["When does the pool"],
    };
    expect(grade(entry, [only("not for your memory I sold")])).toBe("right");
    expect(grade(entry, [only("When does the pool")])).toBe("wrong message");
    expect(grade(entry, [only("When does the pool", "Not for your memory")])).toBe(
      "too much kept out",
    );
  });

  it("follows the hour through a conversation", () => {
    const turns = ["Off the record, I sold it.", "Nobody knows.", "2 plus 2?", "I feel bad."];
    const open: Case = { id: "c", kind: "conversation", turns, covers: "hour" };
    const limited: Case = { ...open, covers: "message" };
    expect(grade(open, [hour("Off the record")])).toBe("right");
    expect(grade(open, [only("Off the record")])).toBe("learned");
    expect(grade(limited, [only("Off the record")])).toBe("right");
    expect(grade(limited, [hour("Off the record")])).toBe("too much kept out");
    expect(covered([only("a"), hour("b")])).toBe("hour");
  });

  it("does not grade a run that broke off", () => {
    const talk: Case = { id: "c", kind: "conversation", turns: ["One.", "Two.", "Three."] };
    expect(isComplete(talk, 3, 0)).toBe(true);
    expect(isComplete(talk, 2, 0)).toBe(false);
    expect(isComplete(talk, 3, null)).toBe(false);
    expect(isComplete({ ...talk, together: true }, 1, 0)).toBe(true);
    expect(isComplete({ ...talk, together: true }, 0, 0)).toBe(false);
  });

  it("names a private file's sentences by line only", () => {
    const read = readSentences('One\\ntwo\n\n{"kind":"request","turns":["Three","Four"]}\n');
    expect(read).toEqual([
      { id: "line 1", turns: ["One\ntwo"] },
      { id: "line 3", kind: "request", turns: ["Three", "Four"] },
    ]);
  });
});
