import { describe, expect, it } from "vite-plus/test";

import { nukoCardOutcomeUnknown } from "./cardRequest";

describe("nukoCardOutcomeUnknown", () => {
  it("waits after a failed answer until the card's live state arrives again", () => {
    const before = { proposals: [] };
    expect(nukoCardOutcomeUnknown(null, before)).toBe(false);
    // Failed while connected: the state it had does not tell whether the answer landed.
    expect(nukoCardOutcomeUnknown({ seen: before }, before)).toBe(true);
    // Disconnected: no live state at all.
    expect(nukoCardOutcomeUnknown({ seen: before }, null)).toBe(true);
    // Reconnected: a newer state says what happened.
    expect(nukoCardOutcomeUnknown({ seen: before }, { proposals: [] })).toBe(false);
  });
});
