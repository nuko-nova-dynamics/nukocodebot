import { describe, expect, it } from "vite-plus/test";

import { nukoSpokenText } from "./spokenText";

describe("nukoSpokenText", () => {
  it("reads a message's words, not its link targets or markdown marks", () => {
    expect(
      nukoSpokenText(
        "Here is [Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)) and the **final** plan.",
      ),
    ).toBe("Here is Mercury and the final plan.");
  });
});
