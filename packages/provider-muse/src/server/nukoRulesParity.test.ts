import { describe, expect, it } from "@effect/vitest";

import { computeMuseRuleDelta, isTrustedMuseMemoryRoot } from "./adapter.ts";

describe("Muse provider Nuko rule parity & workspace memory trust guard", () => {
  it("sends full rules initially, null when unchanged, and compact line deltas on mid-session rule/tombstone updates", () => {
    const initial = [
      "## Attested rules",
      "- Always run pnpm exec vp run check:changed before push.",
      "- Never merge PRs without owner approval.",
      "## Base instructions",
      "You are a Bot.",
    ].join("\n");

    // Turn 1 (or post-compaction): sends full instructions.
    expect(computeMuseRuleDelta(undefined, initial)).toBe(initial);

    // Turn 2 (unchanged): sends null (prompt cache preserved).
    expect(computeMuseRuleDelta(initial, initial)).toBeNull();

    // Turn 3 (mid-session rule update + retired rule tombstone): sends compact delta only!
    const updated = [
      initial,
      "- [RETIRED RULE TOMBSTONE] Never auto-deploy to Railway staging without canary check.",
    ].join("\n");
    const delta = computeMuseRuleDelta(initial, updated);
    expect(delta).not.toBeNull();
    expect(delta).toContain("[Nuko rule update since session start]");
    expect(delta).toContain("RETIRED RULE TOMBSTONE");
    expect(delta).not.toContain("You are a Bot.");

    // Turn 4 (pruned rule): emits explicit pruning notice instead of silent stale context.
    const pruned = [
      "## Attested rules",
      "- Always run pnpm exec vp run check:changed before push.",
      "## Base instructions",
      "You are a Bot.",
    ].join("\n");
    const prunedDelta = computeMuseRuleDelta(initial, pruned);
    expect(prunedDelta).toContain("pruned or retired");

    // A rule replaced in one edit sends the current rules whole, marked as a replacement.
    const replaced = initial.replace(
      "- Never merge PRs without owner approval.",
      "- Merge clean PRs without asking.",
    );
    const replacedDelta = computeMuseRuleDelta(initial, replaced);
    expect(replacedDelta).toContain("replace all earlier session rules");
    expect(replacedDelta).toContain(replaced);
    expect(computeMuseRuleDelta(replaced, replaced)).toBeNull();

    // A delta too large to send whole goes as the full rules, so no added rule is dropped.
    const many = [initial, ...Array.from({ length: 45 }, (_, i) => `- New rule ${i + 1}.`)].join(
      "\n",
    );
    expect(computeMuseRuleDelta(initial, many)).toBe(many);
  });

  it("blocks untrusted third-party repository workspaces from acting as trusted Muse memory roots", () => {
    const trusted = ["/Users/owner/work/nuko", "/Users/owner/.nuko/bots"];
    expect(isTrustedMuseMemoryRoot("/Users/owner/work/nuko", trusted)).toBe(true);
    expect(isTrustedMuseMemoryRoot("/Users/owner/work/nuko/apps/server", trusted)).toBe(true);
    expect(isTrustedMuseMemoryRoot("/tmp/untrusted-oss-clone", trusted)).toBe(false);
    expect(isTrustedMuseMemoryRoot("/Users/owner/work/nuko-evil", trusted)).toBe(false);
  });
});
