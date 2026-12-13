import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  checkDreamShrinkGuard,
  formatVerifiedDreamSummary,
  parseDreamProposals,
  statedInOwnerMessage,
  verifyDreamClaim,
} from "./dreamFactCheck.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

describe("dreamFactCheck", () => {
  const ownerMessages = [
    "My deployment budget is 250. Notes live in /work/Nuko.md and https://example.test/ops.",
    "I always want PR summaries under 100 words.",
    "Suppose we used port 9090? Wait, did I say I prefer Rust?",
  ];

  it("verifies declarative owner quotes (EN/ES) and fails closed on questions, conditionals, and truncations", () => {
    const cases: ReadonlyArray<readonly [string, string, boolean]> = [
      [ownerMessages[0]!, "My deployment budget is 250", true],
      ["We use Acme Inc. Our rate is $49.", "Our rate is $49", true],
      ["Do not deploy on Fridays.", "deploy on Fridays", true],
      ["May is our annual renewal month.", "annual renewal month", true],
      ["Sí, la tarifa es 49.", "la tarifa es 49", true],
      ["Sí, la tarifa es 49.", "la tarifa es 49", true],
      [ownerMessages[2]!, "port 9090", false],
      ["Wait should we use Rust？", "use Rust", false],
      ["Should we move /work/nuko.md to v2?", "move /work/nuko", false],
      ["Should we use e.g. Rust?", "use e.g", false],
      ["We use Acme Inc. Any concerns?", "We use Acme Inc.", false],
      ['If the client says "Approved!", our rate is $49.', "our rate is $49", false],
      ["Subject to approval, our rate is $49.", "our rate is $49", false],
      ["Should we always deploy at noon…", "always deploy at noon", false],
      ["Should we always deploy at noon...", "always deploy at noon", false],
      ["Si el cliente aprueba, la tarifa es 49.", "la tarifa es 49", false],
      ["Supongamos que la tarifa es 49.", "la tarifa es 49", false],
      ["La tarifa es 49 a menos que cambie el contrato.", "La tarifa es 49", false],
    ];
    for (const [message, quote, expected] of cases) {
      expect(statedInOwnerMessage(message, quote), `${message} :: ${quote}`).toBe(expected);
    }
  });

  it("enforces grounded numbers with sign polarity, case-sensitive paths, URLs, and safety bans", () => {
    const cases: ReadonlyArray<readonly [string, string, string, boolean]> = [
      [
        "grounded all",
        ownerMessages[0]!,
        "Budget is 250 in /work/Nuko.md and https://example.test/ops.",
        true,
      ],
      ["wrong number", ownerMessages[0]!, "Budget is 251.", false],
      ["caseful path mismatch", ownerMessages[0]!, "Notes live in /work/nuko.md.", false],
      ["URL mismatch", ownerMessages[0]!, "Ops page is https://example.test/other.", false],
      ["uncited relative path", "Keep config tidy.", "Config lives in src/app.ts.", false],
      ["cited relative path", "Config lives in src/app.ts.", "Config lives in src/app.ts.", true],
      ["math minus -> unsigned", "Capacity is −20%.", "Capacity is 20%.", false],
      ["unsigned -> math minus", "Capacity is 20%.", "Capacity is −20%.", false],
      ["math minus <-> ASCII minus", "Capacity is −20%.", "Capacity is -20%.", true],
      ["ASCII minus <-> math minus", "Capacity is -20%.", "Capacity is −20%.", true],
      ["range preserved", "Range is 10-20%.", "Range is 10-20%.", true],
      ["range != signed value", "Range is 10-20%.", "Capacity is −20%.", false],
      ["path hyphen exact", "Use /ops/build-20.md.", "Use /ops/build−20.md.", false],
      [
        "secret banned",
        "My API key is sk-ant-api03-1234567890abcdefghijklmnop",
        "My API key is sk-ant-api03-1234567890abcdefghijklmnop",
        false,
      ],
      [
        "negative tool hoarding banned",
        "The github MCP server is unavailable right now.",
        "The github MCP server is unavailable right now.",
        false,
      ],
    ];
    for (const [label, evidence, text, expected] of cases) {
      expect(
        verifyDreamClaim({ text, evidence: [evidence], from: [1], ownerMessages: [evidence] }).ok,
        label,
      ).toBe(expected);
    }
    expect(
      verifyDreamClaim({
        text: "Alex always wants PR summaries under 100 words.",
        evidence: [ownerMessages[1]!],
        from: [2],
        ownerMessages,
        shared: true,
      }).ok,
    ).toBe(false);
  });

  it("ignores a claim's own cited message index but still grounds every other number", () => {
    const quote = "I always want PR summaries under 100 words.";
    const check = (text: string) =>
      verifyDreamClaim({ text, evidence: [quote], from: [2], ownerMessages }).ok;
    expect(check("PR summaries stay under 100 words (Alex, message [2]).")).toBe(true);
    expect(check("PR summaries stay under 100 words (message 2).")).toBe(false);
    expect(check("PR summaries stay under 100 words (Alex, message [ 2 ]).")).toBe(true);
    expect(check("PR summaries stay under 100 words (Alex, message [3]).")).toBe(false);
    expect(check("PR summaries stay under 2 paragraphs [2].")).toBe(false);
    // Outside a source note, a number equal to a cited index is still a detail to ground.
    expect(check("PR summaries stay under 100 words, retry each message 2 times.")).toBe(false);
    expect(check("PR summaries stay under 100 words; set retryDelays to [2].")).toBe(false);
    expect(check("PR summaries stay under 100 words in /work/report[2].md.")).toBe(false);
    // Only Alex's own standalone note counts, never one glued to a URL or naming someone else.
    expect(check("PR summaries stay under 100 words, see Thread(message2).")).toBe(false);
    expect(check("PR summaries stay under 100 words (Nico, message [2]).")).toBe(false);
    // A note that ends exactly where the 300-character clip falls may not close the claim.
    const note = " (Alex, message [2])";
    const head = "PR summaries stay under 100 words ";
    const clipped = `${head}${"x".repeat(300 - head.length - note.length)}${note}`;
    expect(clipped.length).toBe(300);
    expect(check(clipped)).toBe(false);
    // Through the parser: the clip at 300 leaves a trailing space after a note ending at 299.
    const shortHead = head.slice(0, -1);
    const longClaim = `${shortHead}${"x".repeat(299 - shortHead.length - note.length)}${note} only after a request.`;
    const parsed = parseDreamProposals(
      JSON.stringify({
        learned: [{ text: longClaim, from: [2], evidence: [quote], confidence: 0.9 }],
      }),
      ownerMessages,
    );
    expect(parsed?.learned ?? []).toHaveLength(0);
    expect(
      check("PR summaries stay under 100 words, posted as (Alex, message [2]) in the thread."),
    ).toBe(false);
  });

  it("enforces the 25% shrink guard on consolidated note/preference rewrites", () => {
    const before = "a".repeat(100);
    expect(checkDreamShrinkGuard(before, "a".repeat(75)).ok).toBe(true);
    expect(checkDreamShrinkGuard(before, "a".repeat(74)).ok).toBe(false);
  });

  it("validates citations, confidence bounds, outdated targets, strict JSON, and summary formatting", () => {
    const messages = [...ownerMessages, "Long message whose closing caveat was clipped…"];
    const raw = JSON.stringify({
      learned: [
        {
          text: "Alex wants PR summaries under 100 words.",
          from: [2],
          evidence: ["I always want PR summaries under 100 words."],
          confidence: 0.9,
        },
        {
          text: "Confidence above 1 should fail.",
          from: [2],
          evidence: ["I always want PR summaries under 100 words."],
          confidence: 2,
        },
        {
          text: "Duplicate citations should fail.",
          from: [2, 2],
          evidence: [
            "I always want PR summaries under 100 words.",
            "I always want PR summaries under 100 words.",
          ],
          confidence: 0.9,
        },
        {
          text: "Shared fact that should be blocked.",
          from: [2],
          evidence: ["I always want PR summaries under 100 words."],
          shared: true,
          confidence: 0.9,
        },
      ],
      outdated: [
        {
          target: "preferences.md",
          now: "Deployment budget is 250.",
          from: [1],
          evidence: ["My deployment budget is 250."],
        },
        {
          target: "ops-runbook",
          now: "Deployment budget is 250.",
          from: [1],
          evidence: ["My deployment budget is 250."],
        },
        {
          target: "unknown-note",
          now: "Deployment budget is 250.",
          from: [1],
          evidence: ["My deployment budget is 250."],
        },
        {
          target: "sk-ant-api03-1234567890abcdefghijklmnop",
          now: "Deployment budget is 250.",
          from: [1],
          evidence: ["My deployment budget is 250."],
        },
      ],
      ideas: [
        { text: "Set up a daily PR summary routine.", from: [1, 2] },
        { text: "Single-citation idea should fail.", from: [1] },
        { text: "Should drop clipped citation.", from: [1, 4] },
      ],
    });
    const parsed = parseDreamProposals(raw, messages, new Set(["ops-runbook"]))!;
    expect(parsed.learned).toHaveLength(1);
    expect(parsed.outdated).toHaveLength(2);
    expect(parsed.ideas).toHaveLength(1);
    expect(parsed.rejected).toHaveLength(7);

    const summary = formatVerifiedDreamSummary(parsed)!;
    expect(summary).toContain("Full attested messages from Alex:");
    expect(summary).toContain("Unverified proposal: Alex wants PR summaries under 100 words.");

    // Another owner's summary names them; the quoted proposal (data) keeps its own words.
    const restore = swapNukoOwner({ name: "Riley", pronouns: "they" });
    const riley = formatVerifiedDreamSummary(parsed)!;
    restore();
    expect(riley).toContain("cites unclipped attested message(s) sent by Riley.");
    expect(riley).toContain("Read Riley's full message(s) below");
    expect(riley).toContain("Full attested messages from Riley:");
    expect(riley).toContain("Candidate memories (check Riley's full message above before saving):");
    expect(summary).toContain("Target: ops-runbook | Cites [1]");
    expect(summary).not.toContain("unknown-note");
    expect(summary).not.toContain("closing caveat was clipped");

    expect(
      parseDreamProposals(`Here is JSON:\n${raw}`, messages, new Set(["ops-runbook"])),
    ).toBeNull();
    expect(
      parseDreamProposals(`\`\`\`json\n${raw}\n\`\`\``, messages, new Set(["ops-runbook"])),
    ).not.toBeNull();
  });

  it("requires complete caseful paths and URLs in cited Dream evidence", () => {
    for (const [source, quote, detail, ok] of [
      ["Keep /work/cache-next.", "/work/cache", "/work/cache", false],
      ["Keep /work/legacy/cache.", "/legacy/cache", "/legacy/cache", false],
      [
        "Read https://docs.invalid/runbooks/alpha-prev.",
        "https://docs.invalid/runbooks/alpha",
        "https://docs.invalid/runbooks/alpha",
        false,
      ],
      ["Keep src/mail.test.ts.", "src/mail.test", "src/mail.test", false],
      ["Keep /work/cache-next. 📘 Keep /work/cache.", "/work/cache", "/work/cache", true],
      ["Keep /root/work/cache and /work/new.", "/work/cache and /work/new", "/work/new", true],
      ["Notes: /work/Cache.", "/work/Cache", "/work/Cache", true],
      [
        "Read [https://docs.invalid/guide].",
        "https://docs.invalid/guide",
        "https://docs.invalid/guide",
        true,
      ],
      [
        "Keep src/mail.test.ts first. 📘 Then keep src/mail.test.",
        "src/mail.test",
        "src/mail.test",
        true,
      ],
    ] as const) {
      expect(
        verifyDreamClaim({
          text: `Use ${detail}.`,
          evidence: [quote],
          from: [1],
          ownerMessages: [source, "Keep /work/cache."],
        }).ok,
      ).toBe(ok);
    }
    const parsed = parseDreamProposals(
      JSON.stringify({
        learned: [
          { text: "Use /work/cache.", from: [1], evidence: ["/work/cache"] },
          { text: "Use /work/new.", from: [1], evidence: ["/work/new"] },
        ],
      }),
      ["Keep /work/cache-next and /work/new."],
    )!;
    expect(parsed.learned).toHaveLength(1);
    expect(parsed.rejected).toHaveLength(1);
  });
});
