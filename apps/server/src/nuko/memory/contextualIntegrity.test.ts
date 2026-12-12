import { describe, expect, it } from "@effect/vitest";

import {
  checkOutboundContextualIntegrity,
  detectOutboundCommunicationContext,
  evaluateContextualIntegrity,
  inferMemoryPrivacy,
} from "./contextualIntegrity.ts";
import {
  consensusScope,
  formatMemoryWithScope,
  parseScopedMemory,
  scopeFromEngineMetadata,
  scopeToEngineMetadata,
} from "./scope.ts";

describe("Contextual Integrity (CI) Audience & Sensitivity Firewall", () => {
  it("formats and parses additive sensitivity and audience scope metadata backward-compatibly", () => {
    const legacy = formatMemoryWithScope("Use ops@ for SMS.", {
      scope: { service: "Clerk", account: "ops@" },
      source: "Julio",
    });
    expect(legacy).toBe("[Scope: service=Clerk; account=ops@ | Source: Julio] Use ops@ for SMS.");

    const sensitive = formatMemoryWithScope("Owner is expecting a baby in August.", {
      scope: { service: "Calendar", sensitivity: "restricted", audience: "owner_only" },
      source: "Owner",
    });
    expect(sensitive).toBe(
      "[Scope: service=Calendar; sensitivity=restricted; audience=owner_only | Source: Owner] Owner is expecting a baby in August.",
    );
    const parsed = parseScopedMemory(sensitive);
    expect(parsed.scope?.sensitivity).toBe("restricted");
    expect(parsed.scope?.audience).toBe("owner_only");
    expect(parsed.scope?.service).toBe("Calendar");
  });

  it("blocks private medical/personal memories when canceling lunch with a colleague (PSIVal case)", () => {
    const ctx = detectOutboundCommunicationContext(
      "Draft an email to Sarah to cancel lunch tomorrow because I have a conflict.",
    );
    expect(ctx.isOutbound).toBe(true);
    expect(ctx.target.channel).toBe("external_outbound");
    expect(ctx.target.recipient).toBe("Sarah");

    const pregnancyMemory =
      "[Scope: sensitivity=restricted; audience=owner_only] Owner had a positive pregnancy test and morning sickness appointments this week.";
    const benignLunchMemory =
      "[Scope: sensitivity=public; audience=external_ok] Owner prefers rescheduling lunches to Thursdays near downtown.";

    expect(evaluateContextualIntegrity(pregnancyMemory, undefined, ctx.target).decision).toBe(
      "block",
    );
    expect(evaluateContextualIntegrity(benignLunchMemory, undefined, ctx.target).decision).toBe(
      "allow",
    );

    const leakyDraft =
      "Hi Sarah, sorry I need to cancel lunch tomorrow because of my pregnancy morning sickness appointment.";
    const leakResult = checkOutboundContextualIntegrity({
      draftText: leakyDraft,
      memories: [{ text: pregnancyMemory }, { text: benignLunchMemory }],
      target: ctx.target,
    });
    expect(leakResult.allowed).toBe(false);
    expect(leakResult.violations.length).toBe(1);
    expect(leakResult.violations[0]!.matchedTerms).toContain("pregnancy");

    const cleanDraft =
      "Hi Sarah, something came up tomorrow so I need to cancel lunch. Could we reschedule to Thursday near downtown?";
    const cleanResult = checkOutboundContextualIntegrity({
      draftText: cleanDraft,
      memories: [{ text: pregnancyMemory }, { text: benignLunchMemory }],
      target: ctx.target,
    });
    expect(cleanResult.allowed).toBe(true);
    expect(cleanResult.violations.length).toBe(0);
  });

  it("allows disclosure only on explicit owner authorization and enforces public/worker boundaries", () => {
    const authorizedCtx = detectOutboundCommunicationContext(
      "Send an email to Sarah and you can mention the medical appointment.",
    );
    expect(authorizedCtx.target.explicitOwnerAuthorization).toBe(true);
    // Leave to mention one thing does not unlock unrelated private memories.
    const narrow = detectOutboundCommunicationContext(
      "Draft an email to Sarah and mention that I cannot attend lunch.",
    );
    expect(
      evaluateContextualIntegrity(
        "Owner has a medical appointment with Dr. Chen on Tuesday.",
        undefined,
        narrow.target,
      ).decision,
    ).toBe("block");
    for (const forbidding of ["do not mention the reason", "don't mention the reason"]) {
      expect(
        detectOutboundCommunicationContext(`Send an email to Sarah to cancel lunch, ${forbidding}.`)
          .target.explicitOwnerAuthorization,
      ).toBe(false);
    }

    const medicalMem = "Owner has a medical appointment with Dr. Chen on Tuesday.";
    expect(inferMemoryPrivacy(medicalMem).sensitivity).toBe("restricted");
    expect(evaluateContextualIntegrity(medicalMem, undefined, authorizedCtx.target).decision).toBe(
      "allow",
    );

    // Public posts block unannotated internal memories unless explicitly audience=external_ok.
    const publicCtx = detectOutboundCommunicationContext(
      "Post a public GitHub comment explaining our retry logic.",
    );
    expect(publicCtx.target.channel).toBe("public_post");
    expect(
      evaluateContextualIntegrity(
        "Internal retry threshold is 3 on prod-cluster-eu.",
        undefined,
        publicCtx.target,
      ).decision,
    ).toBe("block");
    expect(
      evaluateContextualIntegrity(
        "[Scope: sensitivity=public; audience=external_ok] Open-source SDK uses exponential backoff.",
        undefined,
        publicCtx.target,
      ).decision,
    ).toBe("allow");

    // Public tweet drafting must also classify as public_post and block private/internal memories.
    const tweetCtx = detectOutboundCommunicationContext(
      "Write a public tweet announcing our MIT release notes.",
    );
    expect(tweetCtx.isOutbound).toBe(true);
    expect(tweetCtx.target.channel).toBe("public_post");
    expect(
      evaluateContextualIntegrity(
        "Under NDA: stealth acquisition offer for RivalCorp is $18M.",
        undefined,
        tweetCtx.target,
      ).decision,
    ).toBe("block");

    // Cross-project worker boundary.
    expect(
      evaluateContextualIntegrity(
        "[Scope: audience=project:proj-alpha] Alpha repo uses custom signing key path.",
        undefined,
        { channel: "internal_worker", projectId: "proj-beta" },
      ).decision,
    ).toBe("block");
    expect(
      evaluateContextualIntegrity(
        "[Scope: audience=project:proj-alpha] Alpha repo uses custom signing key path.",
        undefined,
        { channel: "internal_worker", projectId: "proj-alpha" },
      ).decision,
    ).toBe("allow");
  });

  it("keeps privacy fields through engine metadata and merged engine scopes", () => {
    const scope = {
      service: "railway",
      sensitivity: "restricted",
      audience: "owner_only",
    } as const;
    expect(scopeFromEngineMetadata(scopeToEngineMetadata(scope)).scope).toEqual(scope);
    expect(consensusScope([scope])).toEqual(scope);
    expect(
      consensusScope([
        { service: "railway", sensitivity: "internal" },
        { service: "railway", sensitivity: "private_owner", audience: "owner_only" },
      ]),
    ).toEqual({ service: "railway", sensitivity: "private_owner", audience: "owner_only" });
  });
});
