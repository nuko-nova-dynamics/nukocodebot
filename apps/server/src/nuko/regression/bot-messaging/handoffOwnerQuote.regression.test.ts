/**
 * Protected regression tests: a Bot's handoff carries the owner's verbatim words only when it is about them.
 */
import { expect, it } from "@effect/vitest";
import { shouldAttachOwnerVerbatimMessage } from "../../constitution/preAction.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../../owner.ts";

// These tests assert the text Alex's installs get.
beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

// Regression for #624: https://github.com/nuko-nova-dynamics/nuko/pull/624
it("#624 attaches owner verbatim quotes only when the Bot handoff is about that message", () => {
  // Exact incident: Alex's unrelated Bot-setup steer must not attach to a message for Example Studio Ecuador.
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Full permissions put it under remi",
      targetBotName: "Example Studio Ecuador",
      botMessage: "Welcome! Check your client inbox and report anything urgent.",
    }),
  ).toBe(false);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Full permissions put it under remi",
      targetBotName: "Example Studio Ecuador",
      botMessage: "Alex created you to handle Example Studio Ecuador clients and websites.",
    }),
  ).toBe(false);
  // Coincidental shared words without an explicit link to the owner's request stay false (S1).
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Full permissions put it under remi",
      targetBotName: "Remi",
      botMessage: "Confirm Remi has full permissions to approve client invoices.",
    }),
  ).toBe(false);
  // Shared recipient without topic alignment or anaphoric forward stays false (S1).
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Ask Claude to review billing",
      targetBotName: "Claude",
      botMessage: "Claude, can we move Tuesday's standup to 3pm?",
    }),
  ).toBe(false);
  // Identifier matching compares complete tokens, never substrings of longer numbers.
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Check PR #61",
      targetBotName: "Example Studio",
      botMessage: "Can you inspect PR #615 and summarize what broke?",
    }),
  ).toBe(false);
  // Prohibited forwarding instructions never auto-attach, even with shared words or IDs.
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Do not forward this billing note to Claude",
      targetBotName: "Claude",
      botMessage: "Quick billing update for Claude.",
    }),
  ).toBe(false);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Don't tell Example Church about #615 yet",
      targetBotName: "Example Church",
      botMessage: "Alex asked about #615 progress.",
    }),
  ).toBe(false);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Don\u2019t tell Example Church about #615 yet",
      targetBotName: "Example Church",
      botMessage: "Alex asked about #615 progress.",
    }),
  ).toBe(false);
  // Bare acknowledgments and unrelated multi-topic handoffs do not attach.
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Yes, go ahead!",
      targetBotName: "Example Church",
      botMessage: "Deploy the staging branch and verify health checks.",
    }),
  ).toBe(false);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Fix PR #615 CI failure and merge it",
      targetBotName: "Example Studio",
      botMessage: "Hey Example Studio, what is the status of the client onboarding deck?",
    }),
  ).toBe(false);

  // Genuine handoffs about Alex's message DO attach:
  // 1. Explicit owner attribution + topic overlap
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Check the church's emails and contract and say how close the project is",
      targetBotName: "Example Church",
      botMessage:
        "Alex asked us to review the church emails and contract and report project progress.",
    }),
  ).toBe(true);
  // 2. Direct addressing of the target Bot with anaphoric forward or topic alignment
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "send claude the same bug",
      targetBotName: "Claude",
      botMessage: "Raw failure log attached. Investigate this crash.",
    }),
  ).toBe(true);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Ask Example Studio Ecuador to check the website SSL cert",
      targetBotName: "Example Studio Ecuador",
      botMessage: "Please inspect the SSL certificate expiry on the client site.",
    }),
  ).toBe(true);
  // 3. Explicit owner attribution to Remi sharing full permissions context
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Full permissions put it under remi",
      targetBotName: "Remi",
      botMessage: "Alex asked for full permissions putting Example Studio Ecuador under you.",
    }),
  ).toBe(true);
  // 4. Complete PR/issue identifier match
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Check why #615 failed",
      targetBotName: "Example Studio",
      botMessage: "Can you inspect PR #615 and summarize what broke?",
    }),
  ).toBe(true);
  // 5. Spanish request directed to target Bot with accented/unaccented overlap
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Pregúntale a Example Church sobre los correos del contrato",
      targetBotName: "Example Church",
      botMessage: "Revisa los correos del contrato de la iglesia.",
    }),
  ).toBe(true);
  // 6. Explicit includeOwnerMessage opt-in/opt-out handles paraphrases, CJK, and translations (S4)
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Fix CI",
      targetBotName: "Example Studio",
      botMessage: "Repair the build pipeline.",
      includeOwnerMessage: true,
    }),
  ).toBe(true);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "请检查证书",
      targetBotName: "Example Church",
      botMessage: "Alex asked: 请检查网站证书。",
    }),
  ).toBe(true);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Dile a Example Church que revise el contrato de arrendamiento",
      targetBotName: "Example Church",
      botMessage: "Please check the lease expiry dates.",
      includeOwnerMessage: true,
    }),
  ).toBe(true);
  expect(
    shouldAttachOwnerVerbatimMessage({
      ownerMessage: "Check why #615 failed",
      targetBotName: "Example Studio",
      botMessage: "Can you inspect PR #615 and summarize what broke?",
      includeOwnerMessage: false,
    }),
  ).toBe(false);
});
