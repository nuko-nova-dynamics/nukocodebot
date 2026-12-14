import { beforeEach, describe, expect, it } from "@effect/vitest";

import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import {
  compactMicroDreamMaterial,
  MICRO_DREAM_MAX_TOKENS,
  scoreDreamWindow,
} from "./dreamSurprise.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

describe("surprise- and novelty-gated dreaming (scoreDreamWindow)", () => {
  it("skips zero-message and trivial-chatter windows even when ownerMessageCount >= 3", () => {
    const empty = scoreDreamWindow({
      ownerMessages: [],
      exchanges: [],
      minOwnerMessages: 3,
    });
    expect(empty.tier).toBe("skip");
    expect(empty.recommendedTokenBudget).toBe(0);

    const trivialChatter = scoreDreamWindow({
      ownerMessages: ["ok", "Thanks!", "sounds good", "LGTM.", "dale"],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "ok" },
        { role: "owner", ownerIndex: 2, text: "Thanks!" },
        { role: "owner", ownerIndex: 3, text: "sounds good" },
        { role: "owner", ownerIndex: 4, text: "LGTM." },
        { role: "owner", ownerIndex: 5, text: "dale" },
      ],
      minOwnerMessages: 3,
    });
    expect(trivialChatter.tier).toBe("skip");
    expect(trivialChatter.signals.substantiveMessageCount).toBe(0);
    expect(trivialChatter.recommendedTokenBudget).toBe(0);
  });

  it("skips saturated repeat chatter with zero corrections or errors", () => {
    const existingPreferences = [
      "- Prefer concise bullet summaries for deploy reports.",
      "- Never deploy to production on Fridays.",
      "- Always run vp run check:changed before opening pull requests.",
    ].join("\n");

    const saturated = scoreDreamWindow({
      ownerMessages: [
        "Prefer concise bullet summaries for deploy reports.",
        "Never deploy to production on Fridays.",
        "Always run vp run check:changed before opening pull requests.",
      ],
      exchanges: [
        {
          role: "owner",
          ownerIndex: 1,
          text: "Prefer concise bullet summaries for deploy reports.",
        },
        { role: "owner", ownerIndex: 2, text: "Never deploy to production on Fridays." },
        {
          role: "owner",
          ownerIndex: 3,
          text: "Always run vp run check:changed before opening pull requests.",
        },
      ],
      minOwnerMessages: 3,
      existingPreferences,
      recentZeroAppliedDreams: 3,
    });

    expect(saturated.tier).toBe("skip");
    expect(saturated.signals.overlapRatio).toBe(1);
    expect(saturated.signals.saturationPenalty).toBeGreaterThanOrEqual(0.5);
    expect(saturated.recommendedTokenBudget).toBe(0);
  });

  it("triggers a compact micro-dream on 1-to-2-message days with real owner corrections, contradictions, or high-signal errors", () => {
    // 1-message explicit correction day (previously skipped by ownerMessageCount >= 3).
    const oneMsgCorrection = scoreDreamWindow({
      ownerMessages: ["why ops? Clerk uses Ardia on the laptop."],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "why ops? Clerk uses Ardia on the laptop." },
      ],
      minOwnerMessages: 3,
    });
    expect(oneMsgCorrection.tier).toBe("micro");
    expect(oneMsgCorrection.signals.errorScore).toBe(1);
    expect(oneMsgCorrection.signals.detectedCorrectionCount).toBe(1);
    expect(oneMsgCorrection.recommendedTokenBudget).toBe(MICRO_DREAM_MAX_TOKENS);

    // 2-message day with 1 trivial ack + 1 explicit correction.
    const twoMsgCorrection = scoreDreamWindow({
      ownerMessages: ["ok", "Stop using ops@ Chrome for billing tasks, use Ardia instead."],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "ok" },
        {
          role: "owner",
          ownerIndex: 2,
          text: "Stop using ops@ Chrome for billing tasks, use Ardia instead.",
        },
      ],
      minOwnerMessages: 3,
    });
    expect(twoMsgCorrection.tier).toBe("micro");
    expect(twoMsgCorrection.signals.errorScore).toBe(1);

    // 1-message day contradicting existing knowledge claim.
    const oneMsgContradiction = scoreDreamWindow({
      ownerMessages: ["Staging API server listens on port 4200."],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "Staging API server listens on port 4200." },
      ],
      minOwnerMessages: 3,
      existingKnowledgeClaims: [
        { claim: "Staging API server listens on port 3000.", status: "active" },
      ],
    });
    expect(oneMsgContradiction.tier).toBe("micro");
    expect(oneMsgContradiction.signals.contradictionScore).toBe(1);
    expect(oneMsgContradiction.signals.contradictionCount).toBe(1);

    // 1-message day with worker failure + high-severity Day Review finding.
    const oneMsgError = scoreDreamWindow({
      ownerMessages: ["Check why the mobile build failed overnight."],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "Check why the mobile build failed overnight." },
      ],
      minOwnerMessages: 3,
      workerFailureCount: 2,
      dayReviewSection: "[Day review]\n\n- [2] routine failed · laptop: Nightly deploy failed",
    });
    expect(oneMsgError.tier).toBe("micro");
    expect(oneMsgError.signals.errorScore).toBeGreaterThanOrEqual(0.5);

    // 2 routine messages with zero corrections, contradictions, or errors still skip.
    const twoMsgRoutine = scoreDreamWindow({
      ownerMessages: ["I prefer bullet summaries.", "Never deploy on Fridays."],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "I prefer bullet summaries." },
        { role: "owner", ownerIndex: 2, text: "Never deploy on Fridays." },
      ],
      minOwnerMessages: 3,
    });
    expect(twoMsgRoutine.tier).toBe("skip");
  });

  it("never gates rejections and catches English and Spanish correction phrases on 1-2 message windows", () => {
    const correctionPhrases = [
      // Rejections & leading directives
      "no",
      "nope",
      "no thanks",
      "nah",
      "stop deploying directly to prod",
      "don't touch the billing table",
      "para, deja eso como estaba",
      // English correction cues
      "please never use max effort for routine workers",
      "please don't use ops@ for Clerk",
      "please do not use local xcodebuild on Mac",
      "that endpoint is actually on Railway EU-West",
      "run the suite on instabox instead",
      "that browser profile is wrong for Stripe",
      "that's not what i asked",
      "not what i asked for",
      "please don't do that again",
      "that's not right",
      // Spanish correction cues
      "por favor no uses ops@ para Clerk",
      "por favor nunca uses esfuerzo max",
      "por favor deja de usar Safari para Stripe",
      "no lo hagas así",
      "por favor no lo hagas",
      "eso no es lo que pedí",
      "en realidad eso corre en Railway",
      "usa Ardia en vez de Chrome",
      "en lugar de staging, corre esto en prod",
      "mejor usa Opus para este cambio",
      "ese puerto está mal para staging",
      "ese puerto esta mal para staging",
      "ese dominio es incorrecto",
      "ese perfil está equivocado",
      "esa cuenta está equivocada",
    ];

    for (const phrase of correctionPhrases) {
      const oneMsg = scoreDreamWindow({
        ownerMessages: [phrase],
        exchanges: [{ role: "owner", ownerIndex: 1, text: phrase }],
        minOwnerMessages: 3,
      });
      expect(oneMsg.tier, `1-msg window should trigger micro for: ${phrase}`).toBe("micro");
      expect(oneMsg.signals.substantiveMessageCount, `substantive for: ${phrase}`).toBe(1);
      expect(oneMsg.signals.detectedCorrectionCount, `detected correction for: ${phrase}`).toBe(1);
      expect(oneMsg.recommendedTokenBudget).toBe(MICRO_DREAM_MAX_TOKENS);

      const twoMsg = scoreDreamWindow({
        ownerMessages: ["ok", phrase],
        exchanges: [
          { role: "owner", ownerIndex: 1, text: "ok" },
          { role: "owner", ownerIndex: 2, text: phrase },
        ],
        minOwnerMessages: 3,
      });
      expect(twoMsg.tier, `2-msg window should trigger micro for: ${phrase}`).toBe("micro");
      expect(twoMsg.signals.detectedCorrectionCount, `2-msg correction for: ${phrase}`).toBe(1);
    }

    // compactMicroDreamMaterial keeps rejections and never treats them as positive acks.
    const compacted = compactMicroDreamMaterial({
      exchanges: [
        { role: "owner", ownerIndex: 1, at: "2026-12-09T10:00:00Z", text: "ok" },
        { role: "bot", at: "2026-12-09T10:01:00Z", text: "Sure." },
        { role: "owner", ownerIndex: 2, at: "2026-12-09T10:02:00Z", text: "no thanks" },
        { role: "bot", at: "2026-12-09T10:03:00Z", text: "Understood, cancelled." },
      ],
      preferences: "",
      notes: [],
    });
    expect(compacted.ownerMessages).toEqual(["no thanks"]);
    expect(compacted.exchanges.map((e) => [e.role, e.ownerIndex, e.text])).toEqual([
      ["owner", 1, "no thanks"],
      ["bot", undefined, "Understood, cancelled."],
    ]);
  });

  it("never applies historical zero-applied penalty to wholly novel 0%-overlap material and routes severity-3 Day Review findings to micro-dream", () => {
    const novelWindow = scoreDreamWindow({
      ownerMessages: [
        "Set up PostHog funnel alerts for mobile onboarding drop-off.",
        "Configure Sentry release health thresholds for Expo SDK builds.",
        "Add RevenueCat webhook replay tooling for sandbox testing.",
      ],
      exchanges: [
        {
          role: "owner",
          ownerIndex: 1,
          text: "Set up PostHog funnel alerts for mobile onboarding drop-off.",
        },
        {
          role: "owner",
          ownerIndex: 2,
          text: "Configure Sentry release health thresholds for Expo SDK builds.",
        },
        {
          role: "owner",
          ownerIndex: 3,
          text: "Add RevenueCat webhook replay tooling for sandbox testing.",
        },
      ],
      minOwnerMessages: 3,
      existingPreferences: "- Prefer concise bullet summaries for deploy reports.",
      recentZeroAppliedDreams: 6,
    });
    expect(novelWindow.signals.overlapRatio).toBe(0);
    expect(novelWindow.signals.saturationPenalty).toBe(0);
    expect(novelWindow.tier).toBe("full");

    // Severity-3 Day Review finding triggers micro-dream even with 0 errors/corrections on a 1-msg day.
    const sev3OneMsg = scoreDreamWindow({
      ownerMessages: ["Check morning status."],
      exchanges: [{ role: "owner", ownerIndex: 1, text: "Check morning status." }],
      minOwnerMessages: 3,
      dayReviewSection:
        "[Day review]\n\n- [3] standing rule broken · macbook: Merged production billing change without Codex review.",
    });
    expect(sev3OneMsg.signals.dayReviewMaxSeverity).toBe(3);
    expect(sev3OneMsg.tier).toBe("micro");
    expect(sev3OneMsg.recommendedTokenBudget).toBe(MICRO_DREAM_MAX_TOKENS);

    // Severity-3 finding also prevents skipping on a trivial-ack window when owner evidence exists.
    const sev3AckWindow = scoreDreamWindow({
      ownerMessages: ["ok", "thanks", "sounds good"],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "ok" },
        { role: "owner", ownerIndex: 2, text: "thanks" },
        { role: "owner", ownerIndex: 3, text: "sounds good" },
      ],
      minOwnerMessages: 3,
      dayReviewSection:
        "[Day review]\n\n- [3] standing rule broken · macbook: Ran full test suite on laptop.",
    });
    expect(sev3AckWindow.tier).toBe("micro");

    // Severity-3 Day Review finding with actual Day Review evidence triggers micro-dream even at 0 owner messages.
    const sev3ZeroMsg = scoreDreamWindow({
      ownerMessages: [],
      exchanges: [],
      minOwnerMessages: 3,
      dayReviewSection:
        "[Day review]\n\n- [3] standing rule broken · macbook: Merged billing PR without Codex review.",
    });
    expect(sev3ZeroMsg.tier).toBe("micro");
    expect(sev3ZeroMsg.signals.dayReviewMaxSeverity).toBe(3);
    expect(sev3ZeroMsg.recommendedTokenBudget).toBe(MICRO_DREAM_MAX_TOKENS);

    // Without Day Review section text to reflect on, 0 owner messages still skips even if dayReviewMaxSeverity=3.
    const sev3NoSection = scoreDreamWindow({
      ownerMessages: [],
      exchanges: [],
      minOwnerMessages: 3,
      dayReviewMaxSeverity: 3,
    });
    expect(sev3NoSection.tier).toBe("skip");

    // Severity-2 Day Review on a 0-message window still skips.
    const sev2ZeroMsg = scoreDreamWindow({
      ownerMessages: [],
      exchanges: [],
      minOwnerMessages: 3,
      dayReviewSection: "[Day review]\n\n- [2] routine failed · laptop: Nightly deploy failed.",
    });
    expect(sev2ZeroMsg.tier).toBe("skip");
  });

  it("routes substantive multi-exchange windows to full dream and mixed trivial/substantive days to micro", () => {
    const fullDay = scoreDreamWindow({
      ownerMessages: [
        "Run staging database migrations on Railway EU-West before shifting canary traffic.",
        "Keep TestFlight release notes under 200 characters per locale.",
        "Should we move the nightly backup job to 04:00 ET?",
      ],
      exchanges: [
        {
          role: "owner",
          ownerIndex: 1,
          text: "Run staging database migrations on Railway EU-West before shifting canary traffic.",
        },
        {
          role: "owner",
          ownerIndex: 2,
          text: "Keep TestFlight release notes under 200 characters per locale.",
        },
        {
          role: "owner",
          ownerIndex: 3,
          text: "Should we move the nightly backup job to 04:00 ET?",
        },
      ],
      minOwnerMessages: 3,
    });
    expect(fullDay.tier).toBe("full");
    expect(fullDay.signals.unresolvedQuestionCount).toBe(1);
    expect(fullDay.recommendedTokenBudget).toBe(60_000);

    // 4 messages where 3 are trivial acks and 1 is a substantive note -> compact micro-dream.
    const mixedDay = scoreDreamWindow({
      ownerMessages: ["ok", "thanks", "sounds good", "Move analytics sync to Railway US-East."],
      exchanges: [
        { role: "owner", ownerIndex: 1, text: "ok" },
        { role: "owner", ownerIndex: 2, text: "thanks" },
        { role: "owner", ownerIndex: 3, text: "sounds good" },
        { role: "owner", ownerIndex: 4, text: "Move analytics sync to Railway US-East." },
      ],
      minOwnerMessages: 3,
    });
    expect(mixedDay.tier).toBe("micro");
    expect(mixedDay.recommendedTokenBudget).toBe(MICRO_DREAM_MAX_TOKENS);
  });

  it("compacts micro-dream material while keeping 1-based ownerIndex aligned and prioritizing matching notes", () => {
    const compacted = compactMicroDreamMaterial({
      exchanges: [
        { role: "owner", ownerIndex: 1, at: "2026-12-09T10:00:00Z", text: "ok" },
        { role: "bot", at: "2026-12-09T10:01:00Z", text: "Got it." },
        {
          role: "owner",
          ownerIndex: 2,
          at: "2026-12-09T11:00:00Z",
          text: "Stop using ops@ Chrome for Clerk, use Ardia.",
        },
        { role: "bot", at: "2026-12-09T11:01:00Z", text: "Noted, using Ardia for Clerk." },
      ],
      preferences: "- Keep replies concise.\n- Use Ardia for Clerk dashboard on laptop.",
      notes: [
        { slug: "coffee", title: "Coffee", preview: "Favorite roast." },
        { slug: "clerk-auth", title: "Clerk Auth", preview: "Browser profile rules for Clerk." },
      ],
    });

    expect(compacted.ownerMessages).toEqual(["Stop using ops@ Chrome for Clerk, use Ardia."]);
    expect(compacted.exchanges.map((e) => [e.role, e.ownerIndex, e.text])).toEqual([
      ["owner", 1, "Stop using ops@ Chrome for Clerk, use Ardia."],
      ["bot", undefined, "Noted, using Ardia for Clerk."],
    ]);
    expect(compacted.notes[0]?.slug).toBe("clerk-auth");
  });
});
