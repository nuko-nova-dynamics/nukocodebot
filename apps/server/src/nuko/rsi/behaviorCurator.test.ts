import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  RsiBehaviorPolicy,
  type RsiBehaviorStrategy,
} from "@t3tools/contracts/nuko/rsi";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { nukoSessionRulesDigest } from "../sessionRules.ts";
import {
  computeStrategyUtilityScore,
  curateBehaviorPolicy,
  getActiveStrategies,
  getStrategyHarmfulCount,
  getStrategyHelpfulCount,
  isStrategyRetired,
  preserveUtilityOnBehaviorRollback,
  renderActiveBehaviorRulesText,
  scoreBehaviorStrategiesForOutcome,
} from "./behaviorCurator.ts";
import { evaluateBehaviorPolicyQuality } from "./evaluator.ts";
import { evaluateLiveBehaviorReplayCase } from "./liveReplay.ts";

const decodeBehaviorPolicy = Schema.decodeUnknownOption(RsiBehaviorPolicy);

describe("RSI behavior strategy scoring and ACE delta curation", () => {
  it("decodes legacy persisted behavior strategies without utility fields cleanly", () => {
    const legacy = decodeBehaviorPolicy({
      maxActiveStrategies: 8,
      maxTotalStrategyChars: 1_200,
      strategies: [
        {
          id: "legacy-1",
          area: "recovery",
          rule: "Inspect stderr before retrying a failed command.",
          evidenceCount: 3,
          verified: true,
        },
      ],
    });
    expect(Option.isSome(legacy)).toBe(true);
    if (Option.isSome(legacy)) {
      const rule = legacy.value.strategies[0]!;
      expect(getStrategyHelpfulCount(rule)).toBe(0);
      expect(getStrategyHarmfulCount(rule)).toBe(0);
      expect(isStrategyRetired(rule)).toBe(false);
    }
  });

  it("curates strategies via add, edit, and retire deltas without context collapse", () => {
    const initial: RsiBehaviorPolicy = {
      maxActiveStrategies: 6,
      maxTotalStrategyChars: 1_200,
      strategies: [
        {
          id: "s-keep",
          area: "tool_selection",
          rule: "Inspect schema and read target files before editing.",
          evidenceCount: 3,
          verified: true,
          helpfulCount: 4,
          harmfulCount: 0,
          lastMatchedAt: "2026-12-09T11:00:00.000Z",
        },
        {
          id: "s-edit",
          area: "recovery",
          rule: "Check stderr before retrying.",
          evidenceCount: 2,
          verified: true,
          helpfulCount: 2,
          harmfulCount: 1,
          lastMatchedAt: "2026-12-09T11:30:00.000Z",
        },
        {
          id: "s-drop",
          area: "planning",
          rule: "Draft a five-paragraph plan before minor edits.",
          evidenceCount: 1,
          verified: true,
          helpfulCount: 0,
          harmfulCount: 2,
        },
      ],
    };

    const curated = curateBehaviorPolicy(
      initial,
      [
        {
          op: "edit",
          id: "s-edit",
          rule: "Diagnose stderr root cause before retrying failed commands.",
        },
        {
          op: "retire",
          id: "s-drop",
          reason: "Owner prefers concise replies over long plans.",
        },
        {
          op: "add",
          id: "s-new",
          area: "delegation",
          rule: "Scope worker briefs to owned files and targeted checks.",
          evidenceCount: 2,
          verified: true,
        },
      ],
      "2026-12-09T12:00:00.000Z",
    );

    expect(curated.ok).toBe(true);
    if (!curated.ok) return;

    const active = getActiveStrategies(curated.policy);
    expect(active.map((s) => s.id)).toEqual(["s-keep", "s-edit", "s-new"]);

    // Existing utility history on edited strategy is preserved.
    const edited = active.find((s) => s.id === "s-edit")!;
    expect(edited.rule).toBe("Diagnose stderr root cause before retrying failed commands.");
    expect(edited.helpfulCount).toBe(2);
    expect(edited.harmfulCount).toBe(1);
    expect(edited.lastMatchedAt).toBe("2026-12-09T11:30:00.000Z");

    // Retired rule stays in audit history with retiredAt set and is omitted from active prompt.
    const retired = curated.policy.strategies.find((s) => s.id === "s-drop")!;
    expect(isStrategyRetired(retired)).toBe(true);
    expect(retired.retiredReason).toContain("concise");
    const rendered = renderActiveBehaviorRulesText(curated.policy)!;
    expect(rendered).toContain("Inspect schema and read target files");
    expect(rendered).toContain("Scope worker briefs");
    expect(rendered).not.toContain("five-paragraph plan");

    // Adding a duplicate active ID is rejected cleanly.
    const dup = curateBehaviorPolicy(
      curated.policy,
      [{ op: "add", id: "s-keep", area: "planning", rule: "Duplicate rule." }],
      "2026-12-09T12:05:00.000Z",
    );
    expect(dup.ok).toBe(false);
  });

  it("retires dead or low-utility rules to fit maxTotalStrategyChars instead of hard-truncating", () => {
    const policy: RsiBehaviorPolicy = {
      maxActiveStrategies: 6,
      maxTotalStrategyChars: 220,
      strategies: [
        {
          id: "s-helpful",
          area: "recovery",
          rule: "Inspect stderr and isolate failing tests before retrying.",
          evidenceCount: 4,
          verified: true,
          helpfulCount: 6,
          harmfulCount: 0,
          lastMatchedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          id: "s-dead",
          area: "planning",
          rule: "Always write out an exhaustive dependency graph before touching any small config file.",
          evidenceCount: 1,
          verified: true,
          helpfulCount: 0,
          harmfulCount: 1,
          lastMatchedAt: null,
        },
      ],
    };

    const curated = curateBehaviorPolicy(
      policy,
      [
        {
          op: "add",
          id: "s-fresh",
          area: "delegation",
          rule: "Run heavy builds and test suites on instabox cloud boxes.",
          evidenceCount: 2,
          verified: true,
        },
      ],
      "2026-12-09T12:10:00.000Z",
    );
    expect(curated.ok).toBe(true);
    if (!curated.ok) return;

    const active = getActiveStrategies(curated.policy);
    expect(active.map((s) => s.id)).toEqual(["s-helpful", "s-fresh"]);
    expect(curated.autoRetiredBudgetIds).toEqual(["s-dead"]);

    // Rendered text contains whole rules with zero mid-sentence truncation.
    const rendered = renderActiveBehaviorRulesText(curated.policy)!;
    expect(rendered).toContain("Inspect stderr and isolate failing tests before retrying.");
    expect(rendered).toContain("Run heavy builds and test suites on instabox cloud boxes.");
    expect(rendered).not.toContain("exhaustive dependency graph");
    const body = rendered.split("\n").slice(1).join("\n");
    expect(body.length).toBeLessThanOrEqual(policy.maxTotalStrategyChars);

    // Adding an unscored rule at a 1-rule cap must not evict a strictly higher-utility existing rule.
    const starPolicy: RsiBehaviorPolicy = {
      maxActiveStrategies: 1,
      maxTotalStrategyChars: 400,
      strategies: [
        {
          id: "s-star",
          area: "recovery",
          rule: "Always inspect stderr before retrying.",
          evidenceCount: 4,
          verified: true,
          helpfulCount: 10,
          harmfulCount: 0,
        },
      ],
    };
    const displaceAttempt = curateBehaviorPolicy(
      starPolicy,
      [
        {
          op: "add",
          id: "s-unscored",
          area: "planning",
          rule: "Try a new untested heuristic.",
        },
      ],
      "2026-12-09T12:12:00.000Z",
    );
    expect(displaceAttempt.ok).toBe(false);

    // Evaluation and renderer share the exact rendered-line char budget (including area label).
    const exact200RulePolicy: RsiBehaviorPolicy = {
      maxActiveStrategies: 4,
      maxTotalStrategyChars: 200,
      strategies: [
        {
          id: "s-200",
          area: "planning",
          rule: "a".repeat(200),
          evidenceCount: 2,
          verified: true,
        },
      ],
    };
    const quality200 = evaluateBehaviorPolicyQuality(exact200RulePolicy);
    expect(quality200.valid).toBe(false);
    expect(quality200.violations).toContain("bloated");
  });

  it("auto-retires a rule that keeps hurting while a helpful rule survives and ranks first", () => {
    let policy: RsiBehaviorPolicy = {
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "s-hurting",
          area: "planning",
          rule: "Run heavy builds directly on the local MacBook for faster iteration.",
          evidenceCount: 1,
          verified: true,
          helpfulCount: 0,
          harmfulCount: 0,
          lastMatchedAt: null,
        },
        {
          id: "s-helpful",
          area: "recovery",
          rule: "Diagnose stderr root cause before re-running a failed command.",
          evidenceCount: 2,
          verified: true,
          helpfulCount: 0,
          harmfulCount: 0,
          lastMatchedAt: null,
        },
      ],
    };

    // Simulate 3 turns where s-helpful helps and s-hurting causes repeated harm.
    for (let i = 1; i <= 3; i += 1) {
      const ts = `2026-12-09T13:0${i}:00.000Z`;
      const helpRes = scoreBehaviorStrategiesForOutcome(policy, {
        outcome: "helpful",
        strategyIds: ["s-helpful"],
        nowIso: ts,
      });
      policy = helpRes.policy;

      const harmRes = scoreBehaviorStrategiesForOutcome(policy, {
        outcome: "harmful",
        strategyIds: ["s-hurting"],
        nowIso: ts,
      });
      policy = harmRes.policy;
      if (i < 3) {
        expect(harmRes.retiredIds).toEqual([]);
      } else {
        expect(harmRes.retiredIds).toEqual(["s-hurting"]);
      }
    }

    const active = getActiveStrategies(policy);
    expect(active.map((s) => s.id)).toEqual(["s-helpful"]);

    const helpfulStrat = policy.strategies.find((s) => s.id === "s-helpful")!;
    const hurtingStrat = policy.strategies.find((s) => s.id === "s-hurting")!;
    expect(helpfulStrat.helpfulCount).toBe(3);
    expect(helpfulStrat.harmfulCount).toBe(0);
    expect(helpfulStrat.lastMatchedAt).toBe("2026-12-09T13:03:00.000Z");
    expect(isStrategyRetired(helpfulStrat)).toBe(false);

    expect(hurtingStrat.harmfulCount).toBe(3);
    expect(isStrategyRetired(hurtingStrat)).toBe(true);
    expect(computeStrategyUtilityScore(helpfulStrat)).toBeGreaterThan(
      computeStrategyUtilityScore(hurtingStrat),
    );

    // Quality check passes now that the harmful rule is retired, and flags unretired harmful rules.
    expect(evaluateBehaviorPolicyQuality(policy).valid).toBe(true);
    const unretiredHarmful: RsiBehaviorStrategy = {
      ...hurtingStrat,
      retiredAt: null,
      retiredReason: null,
    };
    const badQuality = evaluateBehaviorPolicyQuality({
      ...policy,
      strategies: [helpfulStrat, unretiredHarmful],
    });
    expect(badQuality.valid).toBe(false);
    expect(badQuality.violations).toContain("harmful_strategy");

    // Live owner-correction replay ignores the retired hurting strategy.
    const liveReplay = evaluateLiveBehaviorReplayCase(
      {
        kind: "owner_correction",
        correctionText: "Never run heavy builds on the local MacBook; use instabox.",
        topicTokens: ["heavy", "builds", "local", "macbook", "instabox"],
      },
      policy,
    );
    expect(liveReplay.passed).toBe(true);

    // Rollback of a full-policy update that omitted old helpfulCount must still preserve
    // harm retirement recorded on an unchanged rule.
    const prevWithHistory: RsiBehaviorPolicy = {
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "s-hist",
          area: "planning",
          rule: "Always cache workspace artifacts locally.",
          evidenceCount: 3,
          verified: true,
          helpfulCount: 5,
          harmfulCount: 0,
        },
      ],
    };
    const currentAfterHarm: RsiBehaviorPolicy = {
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "s-hist",
          area: "planning",
          rule: "Always cache workspace artifacts locally.",
          evidenceCount: 3,
          verified: true,
          helpfulCount: 0,
          harmfulCount: 3,
          retiredAt: "2026-12-09T14:00:00.000Z",
          retiredReason: "Auto-retired after repeated harmful outcomes (helpful=0, harmful=3).",
        },
      ],
    };
    const mergedRollback = preserveUtilityOnBehaviorRollback(
      prevWithHistory,
      currentAfterHarm,
      "2026-12-09T14:05:00.000Z",
    );
    expect(mergedRollback.changed).toBe(true);
    const restoredHist = mergedRollback.policy.strategies.find((s) => s.id === "s-hist")!;
    expect(isStrategyRetired(restoredHist)).toBe(true);
    expect(restoredHist.harmfulCount).toBe(3);

    // A second sequential rollback must still preserve the recorded harm retirement.
    const secondRollback = preserveUtilityOnBehaviorRollback(
      prevWithHistory,
      mergedRollback.policy,
      "2026-12-09T14:10:00.000Z",
    );
    const restoredHist2 = secondRollback.policy.strategies.find((s) => s.id === "s-hist")!;
    expect(isStrategyRetired(restoredHist2)).toBe(true);
    expect(restoredHist2.harmfulCount).toBe(3);
  });

  it("keeps rendered prompt and nukoSessionRulesDigest byte-identical across counter and timestamp updates", () => {
    const basePolicy: RsiBehaviorPolicy = {
      maxActiveStrategies: 6,
      maxTotalStrategyChars: 1_200,
      strategies: [
        {
          id: "s-zeta",
          area: "tool_selection",
          rule: "Inspect schema and read target files before editing.",
          evidenceCount: 3,
          verified: true,
          helpfulCount: 10,
          harmfulCount: 0,
          lastMatchedAt: "2026-12-09T10:00:00.000Z",
        },
        {
          id: "s-alpha",
          area: "recovery",
          rule: "Check stderr root cause before retrying failed commands.",
          evidenceCount: 2,
          verified: true,
          helpfulCount: 1,
          harmfulCount: 0,
          lastMatchedAt: "2026-12-09T09:00:00.000Z",
        },
        {
          id: "s-mid",
          area: "delegation",
          rule: "Scope worker briefs to owned files and targeted checks.",
          evidenceCount: 2,
          verified: true,
          helpfulCount: 4,
          harmfulCount: 1,
          lastMatchedAt: "2026-12-09T09:30:00.000Z",
        },
      ],
    };

    const renderedBefore = renderActiveBehaviorRulesText(basePolicy)!;
    const digestBefore = nukoSessionRulesDigest(renderedBefore);

    // Rendered order is deterministic lexicographic strategy.id order, not utility order.
    const linesBefore = renderedBefore.split("\n").slice(1);
    expect(linesBefore).toEqual([
      "- [recovery] Check stderr root cause before retrying failed commands.",
      "- [delegation] Scope worker briefs to owned files and targeted checks.",
      "- [tool_selection] Inspect schema and read target files before editing.",
    ]);

    // Flip utility rankings and lastMatchedAt across all active strategies without retiring any.
    let updated = basePolicy;
    for (let i = 0; i < 15; i += 1) {
      updated = scoreBehaviorStrategiesForOutcome(updated, {
        outcome: "helpful",
        strategyIds: ["s-alpha"],
        nowIso: `2026-12-10T12:${String(i).padStart(2, "0")}:00.000Z`,
      }).policy;
    }
    updated = scoreBehaviorStrategiesForOutcome(updated, {
      outcome: "harmful",
      strategyIds: ["s-zeta"],
      nowIso: "2026-12-10T13:00:00.000Z",
    }).policy;
    updated = scoreBehaviorStrategiesForOutcome(updated, {
      outcome: "helpful",
      strategyIds: ["s-mid"],
      nowIso: "2026-12-10T14:00:00.000Z",
    }).policy;

    const renderedAfter = renderActiveBehaviorRulesText(updated)!;
    const digestAfter = nukoSessionRulesDigest(renderedAfter);

    expect(renderedAfter).toBe(renderedBefore);
    expect(digestAfter).toBe(digestBefore);

    // Shuffling input array order also preserves byte-identical output and digest.
    const shuffled: RsiBehaviorPolicy = {
      ...updated,
      strategies: [...updated.strategies].reverse(),
    };
    expect(renderActiveBehaviorRulesText(shuffled)).toBe(renderedBefore);
    expect(nukoSessionRulesDigest(renderActiveBehaviorRulesText(shuffled)!)).toBe(digestBefore);
  });

  it("still selects top-K strategies by utility when over budget, then renders selected IDs in stable order", () => {
    const overBudgetPolicy: RsiBehaviorPolicy = {
      maxActiveStrategies: 2,
      maxTotalStrategyChars: 1_200,
      strategies: [
        {
          id: "s-01-low",
          area: "planning",
          rule: "Low utility rule that should not fit.",
          evidenceCount: 1,
          verified: true,
          helpfulCount: 0,
          harmfulCount: 1,
          lastMatchedAt: null,
        },
        {
          id: "s-03-top",
          area: "recovery",
          rule: "Highest utility rule selected first.",
          evidenceCount: 3,
          verified: true,
          helpfulCount: 8,
          harmfulCount: 0,
          lastMatchedAt: "2026-12-10T12:00:00.000Z",
        },
        {
          id: "s-02-second",
          area: "context",
          rule: "Second highest utility rule selected second.",
          evidenceCount: 2,
          verified: true,
          helpfulCount: 3,
          harmfulCount: 0,
          lastMatchedAt: "2026-12-10T11:00:00.000Z",
        },
      ],
    };

    const rendered = renderActiveBehaviorRulesText(overBudgetPolicy)!;
    const lines = rendered.split("\n").slice(1);
    expect(lines).toEqual([
      "- [context] Second highest utility rule selected second.",
      "- [recovery] Highest utility rule selected first.",
    ]);
  });

  it("breaks equal-utility ties deterministically by strategy.id before budget truncation regardless of input order", () => {
    const equalStrategies: ReadonlyArray<RsiBehaviorStrategy> = [
      {
        id: "s-gamma",
        area: "planning",
        rule: "Gamma equal-utility rule.",
        evidenceCount: 2,
        verified: true,
        helpfulCount: 3,
        harmfulCount: 0,
        lastMatchedAt: "2026-12-10T12:00:00.000Z",
      },
      {
        id: "s-alpha",
        area: "recovery",
        rule: "Alpha equal-utility rule.",
        evidenceCount: 2,
        verified: true,
        helpfulCount: 3,
        harmfulCount: 0,
        lastMatchedAt: "2026-12-10T12:00:00.000Z",
      },
      {
        id: "s-beta",
        area: "context",
        rule: "Beta equal-utility rule.",
        evidenceCount: 2,
        verified: true,
        helpfulCount: 3,
        harmfulCount: 0,
        lastMatchedAt: "2026-12-10T12:00:00.000Z",
      },
    ];

    const forward = renderActiveBehaviorRulesText({
      maxActiveStrategies: 2,
      maxTotalStrategyChars: 1_200,
      strategies: equalStrategies,
    });
    const reversed = renderActiveBehaviorRulesText({
      maxActiveStrategies: 2,
      maxTotalStrategyChars: 1_200,
      strategies: [...equalStrategies].reverse(),
    });
    expect(forward).toBe(reversed);
    expect(forward!.split("\n").slice(1)).toEqual([
      "- [recovery] Alpha equal-utility rule.",
      "- [context] Beta equal-utility rule.",
    ]);
  });
});
