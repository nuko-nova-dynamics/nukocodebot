import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import evalFixture from "./eval/evalFixture.json" with { type: "json" };
import { maskActivityText } from "./masking.ts";
import type { AlreadyHandledVerdict, GrayZoneClassifier } from "./modelFallback.ts";
import { CODE_ONLY_DECISION_THRESHOLD, isEntryActionable, scoreUserActivity } from "./scorer.ts";
import { evaluateAlreadyHandledEntries } from "./service.ts";
import type { UserActivityEntry } from "./types.ts";

interface EvalCase {
  readonly id: string;
  readonly label: AlreadyHandledVerdict;
  readonly positive: boolean;
  readonly expectedIds: ReadonlyArray<string>;
  readonly excludeThreadIds?: ReadonlyArray<string> | undefined;
  readonly request: string;
}

const entries = evalFixture.entries as ReadonlyArray<UserActivityEntry>;
const cases = evalFixture.cases as ReadonlyArray<EvalCase>;
const referenceNowMs = Date.parse(evalFixture.referenceNowIso);

/**
 * Deterministic gray-zone oracle stub used to verify 2-stage cascade routing (confirming clear
 * cases skip model invocation while gray-zone scores in [0.36, 0.56) escalate with top-3 recall
 * 1.000). Does not invoke live external models in unit CI.
 */
const makeGrayZoneOracleStub = (testCase: EvalCase): GrayZoneClassifier => {
  return ({ candidates }) =>
    Effect.succeed(
      testCase.positive
        ? {
            verdict: testCase.label,
            matchedId:
              candidates.find((c) => testCase.expectedIds.includes(c.entry.id))?.entry.id ?? null,
            confidence: 0.94,
            reason: `Matched candidate for ${testCase.id}.`,
            modelUsed: "opencode/muse-ember-1.1-free",
            usedFailover: false,
          }
        : {
            verdict: testCase.label,
            matchedId:
              testCase.label === "related_but_different" ? (candidates[0]?.entry.id ?? null) : null,
            confidence: 0.75,
            reason: `Distinguished negative case ${testCase.id}.`,
            modelUsed: "opencode/muse-ember-1.1-free",
            usedFailover: false,
          },
    );
};

describe("AlreadyHandled 37-case synthetic benchmark eval", () => {
  it("contains 37 synthetic cases (18 positive, 19 negative) with zero unmasked PII or VINs", () => {
    expect(cases).toHaveLength(37);
    expect(cases.filter((c) => c.positive)).toHaveLength(18);
    expect(cases.filter((c) => !c.positive)).toHaveLength(19);

    const rawVinPattern =
      /(?<![A-Za-z0-9])(?=[A-HJ-NPR-Za-hj-npr-z0-9]*[G-HJ-NPR-Zg-hj-npr-z])(?=(?:[A-Za-z]*[0-9]){4})[A-HJ-NPR-Za-hj-npr-z0-9]{17}(?![A-Za-z0-9])/u;
    for (const entry of entries) {
      expect(maskActivityText(entry.title, 600)).toBe(entry.title.trim());
      expect(entry.firstUser).not.toMatch(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/u);
      expect(entry.lastMsg).not.toMatch(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/u);
      expect(entry.firstUser).not.toMatch(rawVinPattern);
      expect(entry.lastMsg).not.toMatch(rawVinPattern);
    }
    for (const testCase of cases) {
      expect(testCase.request).not.toMatch(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/u);
      expect(testCase.request).not.toMatch(rawVinPattern);
    }
  });

  it("achieves high code-only BM25+coverage metrics (F1 >= 0.94, P >= 0.94, Top-3 recall = 1.00)", () => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    let top3Hits = 0;
    let grayCount = 0;

    for (const testCase of cases) {
      const scored = scoreUserActivity(testCase.request, entries, {
        topK: 3,
        nowMs: referenceNowMs,
        ...(testCase.excludeThreadIds === undefined
          ? {}
          : { excludeThreadIds: new Set(testCase.excludeThreadIds) }),
      });
      if (scored.zone === "gray") grayCount += 1;
      const actionableTop =
        scored.candidates.find((candidate) => isEntryActionable(candidate.entry)) ?? null;
      const predPositive =
        actionableTop !== null && actionableTop.score >= CODE_ONLY_DECISION_THRESHOLD;
      const topIsExpected =
        actionableTop !== null && testCase.expectedIds.includes(actionableTop.entry.id);
      const anyTop3Expected = scored.candidates.some(
        (candidate) =>
          isEntryActionable(candidate.entry) && testCase.expectedIds.includes(candidate.entry.id),
      );

      if (testCase.positive) {
        if (anyTop3Expected) top3Hits += 1;
        if (predPositive && topIsExpected) tp += 1;
        else if (predPositive && !topIsExpected) {
          fp += 1;
          fn += 1;
        } else {
          fn += 1;
        }
      } else {
        if (predPositive) fp += 1;
        else tn += 1;
      }
    }

    const precision = tp / Math.max(1, tp + fp);
    const recall = tp / Math.max(1, tp + fn);
    const f1 = (2 * precision * recall) / Math.max(1e-9, precision + recall);
    const top3Recall = top3Hits / cases.filter((c) => c.positive).length;

    expect(precision).toBeGreaterThanOrEqual(0.94);
    expect(recall).toBeGreaterThanOrEqual(0.88);
    expect(f1).toBeGreaterThanOrEqual(0.94);
    expect(top3Recall).toBe(1.0);
    expect(tn).toBeGreaterThanOrEqual(18);
    expect(grayCount / cases.length).toBeLessThanOrEqual(0.45);
  });

  it.effect(
    "routes gray-zone cases cleanly with 1.000 oracle cascade F1 while skipping model on clear cases",
    () =>
      Effect.gen(function* () {
        let tp = 0;
        let fp = 0;
        let fn = 0;
        let tn = 0;
        let modelEscalations = 0;

        for (const testCase of cases) {
          const res = yield* evaluateAlreadyHandledEntries({
            topic: testCase.request,
            entries,
            mode: "full",
            nowMs: referenceNowMs,
            classifier: makeGrayZoneOracleStub(testCase),
            ...(testCase.excludeThreadIds === undefined
              ? {}
              : { excludeThreadIds: new Set(testCase.excludeThreadIds) }),
          });
          if (res.stage === "model_primary" || res.stage === "model_fallback") {
            modelEscalations += 1;
          }
          const matchedExpected =
            res.matched !== null && testCase.expectedIds.includes(res.matched.id);

          if (testCase.positive) {
            expect(res.verdict).toBe(testCase.label);
            if (res.verdict === testCase.label && matchedExpected) tp += 1;
            else fn += 1;
          } else {
            expect(res.verdict).not.toBe("already_handled");
            expect(res.verdict).not.toBe("in_progress");
            if (res.verdict === "already_handled" || res.verdict === "in_progress") fp += 1;
            else tn += 1;
          }
        }

        const precision = tp / Math.max(1, tp + fp);
        const recall = tp / Math.max(1, tp + fn);
        const f1 = (2 * precision * recall) / Math.max(1e-9, precision + recall);

        expect(precision).toBe(1.0);
        expect(recall).toBe(1.0);
        expect(f1).toBe(1.0);
        expect(tn).toBe(19);
        expect(modelEscalations).toBeGreaterThan(0);
        expect(modelEscalations).toBeLessThanOrEqual(18);
      }),
  );

  it.effect(
    "individually rejects laptop Codex login, RepWitness source-thread/unrelated launches, and alias stem double-counting in both modes",
    () =>
      Effect.gen(function* () {
        const shortLaptop =
          "Reconnect Expired Codex Login\nReconnect the expired Codex login on laptop";
        const inflectedLaptop =
          "Reconnecting Expired Codex Login\nReconnecting the expired Codex login on laptop";
        for (const mode of ["code_only", "full"] as const) {
          for (const topic of [shortLaptop, inflectedLaptop]) {
            const laptopRes = yield* evaluateAlreadyHandledEntries({
              topic,
              entries,
              mode,
              nowMs: referenceNowMs,
            });
            expect(laptopRes.verdict).not.toBe("already_handled");
            expect(laptopRes.verdict).not.toBe("in_progress");
          }

          for (const caseId of [
            "N17_repwitness_source_thread_requested_launch",
            "N18_repwitness_unrelated_launch",
            "N19_laptop_codex_login_vs_box_and_whatsapp",
          ]) {
            const testCase = cases.find((c) => c.id === caseId)!;
            const res = yield* evaluateAlreadyHandledEntries({
              topic: testCase.request,
              entries,
              mode,
              nowMs: referenceNowMs,
              ...(testCase.excludeThreadIds === undefined
                ? {}
                : { excludeThreadIds: new Set(testCase.excludeThreadIds) }),
            });
            expect(res.verdict).not.toBe("already_handled");
            expect(res.verdict).not.toBe("in_progress");
          }
        }

        // Below-threshold capped candidates must not reach the gray-zone classifier even when
        // another candidate opens the gray zone.
        const withCodexDoc: ReadonlyArray<UserActivityEntry> = [
          ...entries,
          {
            ...entries[0]!,
            id: "syn-codex-docs",
            title: "Codex login documentation notes",
            firstUser: "Document how Codex CLI login stores OAuth tokens.",
            lastMsg: "Updated Codex login documentation.",
          },
        ];
        const seenByClassifier: Array<string> = [];
        yield* evaluateAlreadyHandledEntries({
          topic: shortLaptop,
          entries: withCodexDoc,
          mode: "full",
          nowMs: referenceNowMs,
          classifier: ({ candidates }) => {
            for (const c of candidates) seenByClassifier.push(c.entry.id);
            return Effect.succeed({
              verdict: "related_but_different",
              matchedId: null,
              confidence: 0.8,
              reason: "distinct",
              modelUsed: "stub",
              usedFailover: false,
            });
          },
        });
        expect(seenByClassifier).not.toContain("syn-38-nuko");

        // Overlapping stem forms ("alias" + "aliases") must merge into one concept slot.
        const aliasEntries: ReadonlyArray<UserActivityEntry> = [
          ...entries,
          {
            ...entries[0]!,
            id: "syn-alias-shell",
            title: "Configure zsh shell alias shortcuts",
            firstUser: "Add a quick zsh shell alias for git status.",
            lastMsg: "Added the zsh shell alias to ~/.zshrc.",
          },
        ];
        const aliasScored = scoreUserActivity("Alias rollout: migrate aliases", aliasEntries, {
          topK: 3,
          nowMs: referenceNowMs,
        });
        const aliasHit = aliasScored.candidates.find((c) => c.entry.id === "syn-alias-shell");
        expect(aliasHit?.matchedTerms ?? []).toHaveLength(1);
        expect(aliasScored.zone).toBe("none");
      }),
  );
});
