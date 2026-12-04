import { describe, expect, it } from "@effect/vitest";

import { isNoteExpired, parseNote, serializeNote } from "./botNotes.ts";

describe("bot notes", () => {
  it("round-trips a note, flattening header values to one line", () => {
    const text = serializeNote({
      title: "Release\nplan",
      summary: "What ships  in 2.1",
      body: "- tag on Friday",
    });
    expect(parseNote("release", text)).toEqual({
      title: "Release plan",
      summary: "What ships in 2.1",
      body: "- tag on Friday\n",
    });
  });

  it("round-trips an optional until date and checks expiry", () => {
    const text = serializeNote({
      title: "Launch freeze",
      summary: "Hold merges during freeze",
      until: "2026-12-05",
      body: "No deploys.",
    });
    const parsed = parseNote("freeze", text);
    expect(parsed.until).toBe("2026-12-05");
    expect(isNoteExpired(parsed, Date.parse("2026-12-06T11:59:59Z"))).toBe(false);
    expect(isNoteExpired(parsed, Date.parse("2026-12-06T12:00:00Z"))).toBe(true);
  });

  it("reads a hand-written file without a header as body, titled by its slug", () => {
    expect(parseNote("scratch", "# Ideas\n---\nnot a header\n")).toEqual({
      title: "scratch",
      summary: "",
      body: "# Ideas\n---\nnot a header\n",
    });
  });
});
