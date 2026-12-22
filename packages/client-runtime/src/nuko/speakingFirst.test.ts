import { describe, expect, it } from "vite-plus/test";

import type { NukoRoster } from "./botRoster.ts";
import { nukoSpeakingFirst } from "./speakingFirst.ts";

const entry = (key: string) => ({ key, bot: key, depth: 0 });
const roster: NukoRoster<string> = {
  pinned: [entry("juniper"), entry("atlas")],
  sections: [
    { id: "work", name: "Work", collapsed: true, entries: [entry("sable"), entry("quill")] },
  ],
  unassigned: [entry("wren")],
  hidden: [entry("otis")],
};
const keys = (entries: ReadonlyArray<{ readonly key: string }>) => entries.map(({ key }) => key);

describe("nukoSpeakingFirst", () => {
  it("puts Bots that need the user first, wherever they sit, and shows each Bot once", () => {
    const view = nukoSpeakingFirst(roster, ["sable", "otis", "atlas"]);
    expect(keys(view.top)).toEqual(["sable", "otis", "atlas", "juniper"]);
    expect(keys(view.sections[0]!.entries)).toEqual(["quill"]);
    expect(keys(view.unassigned)).toEqual(["wren"]);
    expect(keys(view.hidden)).toEqual([]);
  });

  it("keeps the user's own arrangement when nobody needs them", () => {
    const view = nukoSpeakingFirst(roster, []);
    expect(keys(view.top)).toEqual(["juniper", "atlas"]);
    expect(keys(view.sections[0]!.entries)).toEqual(["sable", "quill"]);
    expect(keys(view.hidden)).toEqual(["otis"]);
  });

  it("ignores a Bot that is no longer in the list", () => {
    expect(keys(nukoSpeakingFirst(roster, ["gone"]).top)).toEqual(["juniper", "atlas"]);
  });
});
