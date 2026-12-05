import { describe, expect, it } from "vite-plus/test";

import {
  checkDreamShrinkGuard,
  formatVerifiedDreamSummary,
  parseDreamProposals,
  statedInOwnerMessage,
  verifyDreamClaim,
} from "./dreamFactCheck.ts";

describe("dreamFactCheck", () => {
  const ownerMessages = [
    "My deployment budget is 250. Notes live in /work/Nuko.md and https://example.test/ops.",
    "I always want PR summaries under 100 words.",
    "Suppose we used port 9090? Wait, did I say I prefer Rust?",
  ];

  it("verifies declarative owner quotes and fails closed on questions, conditionals, and truncations", () => {
    expect(statedInOwnerMessage(ownerMessages[0]!, "My deployment budget is 250")).toBe(true);
    expect(statedInOwnerMessage(ownerMessages[1]!, "PR summaries under 100 words")).toBe(true);
    expect(statedInOwnerMessage("We use Acme Inc. Our rate is $49.", "Our rate is $49")).toBe(true);
    expect(statedInOwnerMessage(ownerMessages[2]!, "port 9090")).toBe(false);
    expect(statedInOwnerMessage(ownerMessages[2]!, "I prefer Rust")).toBe(false);
    expect(statedInOwnerMessage("Wait should we use Rust？", "use Rust")).toBe(false);
    // Embedded punctuation, paths, decimals, abbreviations, and blank lines never detach a claim from `?` or conditionals.
    expect(statedInOwnerMessage("Should we move /work/nuko.md to v2?", "move /work/nuko")).toBe(
      false,
    );
    expect(statedInOwnerMessage("Should we use v1.5 or v2.0?", "use v1")).toBe(false);
    expect(statedInOwnerMessage("Should we use e.g. Rust?", "use e.g")).toBe(false);
    expect(
      statedInOwnerMessage("Should we expand to the U.S. next year?", "expand to the U.S"),
    ).toBe(false);
    expect(
      statedInOwnerMessage(
        "Quick question: is our $49 rate still valid for U.S. East?",
        "our $49 rate",
      ),
    ).toBe(false);
    expect(statedInOwnerMessage("Is our rate $49 for Yahoo! users?", "our rate $49")).toBe(false);
    expect(
      statedInOwnerMessage('If the client says "Approved!", our rate is $49.', "our rate is $49"),
    ).toBe(false);
    expect(
      statedInOwnerMessage(
        "If Acme renews, use these terms:\n\n- Our rate is $49.",
        "Our rate is $49",
      ),
    ).toBe(false);
    expect(
      statedInOwnerMessage("If Acme Pty. Ltd. approves, the rate is $49.", "the rate is $49"),
    ).toBe(false);
    expect(statedInOwnerMessage("If we expand, the rate in U.S. East is $49.", "East is $49")).toBe(
      false,
    );
    // Mixed question or conditional messages fail closed at the message level.
    expect(statedInOwnerMessage("We use Acme Inc. Any concerns?", "We use Acme Inc.")).toBe(false);
    expect(
      statedInOwnerMessage("We can sign if we use Acme Inc. Our rate is $49.", "Our rate is $49"),
    ).toBe(false);
    // Standing instructions and declarative statements pass through to Bot review without
    // brittle English grammar heuristics; explicit conditional/hedged phrasing fails closed.
    expect(statedInOwnerMessage("Do all releases on Fridays.", "releases on Fridays")).toBe(true);
    expect(statedInOwnerMessage("Do not deploy on Fridays.", "deploy on Fridays")).toBe(true);
    expect(statedInOwnerMessage("May is our annual renewal month.", "annual renewal month")).toBe(
      true,
    );
    expect(statedInOwnerMessage("Will is our release manager.", "release manager")).toBe(true);
    expect(statedInOwnerMessage("Subject to approval, our rate is $49.", "our rate is $49")).toBe(
      false,
    );
    // Truncated messages ending in ellipsis cannot verify declarative intent.
    expect(statedInOwnerMessage("Should we always deploy at noon…", "always deploy at noon")).toBe(
      false,
    );
    expect(
      statedInOwnerMessage("Should we always deploy at noon...", "always deploy at noon"),
    ).toBe(false);
  });

  it.each([
    "Si el cliente aprueba, la tarifa es 49.",
    "Si el cliente aprueba: la tarifa es 49.",
    "El cliente llegó. Si renueva, la tarifa es 49.",
    "Supongamos que la tarifa es 49.",
    "La tarifa es 49, siempre y cuando aprueben.",
    "En caso de que renueve: la tarifa es 49.",
    "La tarifa es 49 a menos que cambie el contrato.",
  ])("does not learn a hypothetical Spanish price as settled: %s", (message) => {
    const quote = message.includes("La tarifa") ? "La tarifa es 49" : "la tarifa es 49";
    expect(
      verifyDreamClaim({
        text: "The rate is 49.",
        evidence: [quote],
        from: [1],
        ownerMessages: [message],
      }).ok,
    ).toBe(false);
  });

  it.each([
    ["La tarifa es 49.", "La tarifa es 49"],
    ["Sí, la tarifa es 49.", "la tarifa es 49"],
    ["Sí, la tarifa es 49.", "la tarifa es 49"],
    ["Nuestro equipo se llama Si. La tarifa es 49.", "La tarifa es 49"],
    ["SI Labs, nuestro proveedor, dice: la tarifa es 49.", "la tarifa es 49"],
  ])("keeps stated Spanish prices and accented yes eligible: %s", (message, quote) => {
    expect(
      verifyDreamClaim({
        text: "The rate is 49.",
        evidence: [quote],
        from: [1],
        ownerMessages: [message],
      }).ok,
    ).toBe(true);
  });

  it("blocks conditional learned and outdated suggestions without losing the stated preference", () => {
    const messages = [
      "En caso de que se firme: la tarifa es 49.",
      "Sí, prefiero un informe semanal.",
    ];
    const conditional = { from: [1], evidence: ["la tarifa es 49"] };
    const parsed = parseDreamProposals(
      JSON.stringify({
        learned: [
          { text: "The rate is 49.", ...conditional, confidence: 0.99 },
          {
            text: "I prefer a weekly report.",
            from: [2],
            evidence: ["prefiero un informe semanal"],
            confidence: 0.9,
          },
        ],
        outdated: [{ target: "preferences.md", now: "The rate is 49.", ...conditional }],
        ideas: [],
      }),
      messages,
    )!;
    expect(parsed.learned.map(({ text }) => text)).toEqual(["I prefer a weekly report."]);
    expect(parsed.outdated).toEqual([]);
    expect(parsed.rejected).toHaveLength(2);
  });

  it("enforces grounded numbers (with sign), case-sensitive paths, relative paths, and URLs", () => {
    expect(
      verifyDreamClaim({
        text: "Julio's deployment budget is 250 and ops notes live in /work/Nuko.md and https://example.test/ops.",
        evidence: [ownerMessages[0]!],
        from: [1],
        ownerMessages,
      }).ok,
    ).toBe(true);

    expect(
      verifyDreamClaim({
        text: "Julio's deployment budget is 251.",
        evidence: [ownerMessages[0]!],
        from: [1],
        ownerMessages,
      }).ok,
    ).toBe(false);

    // Sign flip (-5 vs 5) is rejected.
    expect(
      verifyDreamClaim({
        text: "Offset is 5 degrees.",
        evidence: ["Offset is -5 degrees."],
        from: [1],
        ownerMessages: ["Offset is -5 degrees."],
      }).ok,
    ).toBe(false);

    // Case-sensitive path mismatch is rejected.
    expect(
      verifyDreamClaim({
        text: "Notes live in /work/nuko.md.",
        evidence: [ownerMessages[0]!],
        from: [1],
        ownerMessages,
      }).ok,
    ).toBe(false);

    // Uncited relative path is rejected.
    expect(
      verifyDreamClaim({
        text: "Config lives in src/app.ts.",
        evidence: ["Keep config tidy."],
        from: [1],
        ownerMessages: ["Keep config tidy."],
      }).ok,
    ).toBe(false);

    // Cited relative path is accepted.
    expect(
      verifyDreamClaim({
        text: "Config lives in src/app.ts.",
        evidence: ["Config lives in src/app.ts."],
        from: [1],
        ownerMessages: ["Config lives in src/app.ts."],
      }).ok,
    ).toBe(true);

    expect(
      verifyDreamClaim({
        text: "Ops page is https://example.test/other.",
        evidence: [ownerMessages[0]!],
        from: [1],
        ownerMessages,
      }).ok,
    ).toBe(false);
  });

  it.each([
    ["negative cannot become unsigned", "Capacity is −20%.", "Capacity is 20%.", false],
    ["unsigned cannot become negative", "Capacity is 20%.", "Capacity is −20%.", false],
    ["math minus supports ASCII negative", "Capacity is −20%.", "Capacity is -20%.", true],
    ["ASCII minus supports math negative", "Capacity is -20%.", "Capacity is −20%.", true],
    ["ASCII sign remains distinct", "Capacity is -20%.", "Capacity is 20%.", false],
    ["ordinary positive survives", "Capacity is 20%.", "Capacity is 20%.", true],
    ["hyphenated range survives", "Range is 10-20%.", "Range is 10-20%.", true],
    ["range is not a signed value", "Range is 10-20%.", "Capacity is −20%.", false],
    [
      "hyphenated URL survives",
      "Use https://example.test/ops-20.",
      "Use https://example.test/ops-20.",
      true,
    ],
    ["path punctuation stays exact", "Use /ops/build-20.md.", "Use /ops/build−20.md.", false],
  ] as const)("checks grounded Dream numeric polarity: %s", (_case, evidence, text, expected) => {
    expect(
      verifyDreamClaim({ text, evidence: [evidence], from: [1], ownerMessages: [evidence] }).ok,
    ).toBe(expected);
  });

  it("refuses shared memory auto-writes, secrets, and negative tool hoarding claims", () => {
    expect(
      verifyDreamClaim({
        text: "Julio always wants PR summaries under 100 words.",
        evidence: [ownerMessages[1]!],
        from: [2],
        ownerMessages,
        shared: true,
      }).ok,
    ).toBe(false);

    const secretMsg = "My API key is sk-ant-api03-1234567890abcdefghijklmnop";
    expect(
      verifyDreamClaim({
        text: secretMsg,
        evidence: [secretMsg],
        from: [1],
        ownerMessages: [secretMsg],
      }).ok,
    ).toBe(false);

    const toolFail = "The github MCP server is unavailable right now.";
    expect(
      verifyDreamClaim({
        text: toolFail,
        evidence: [toolFail],
        from: [1],
        ownerMessages: [toolFail],
      }).ok,
    ).toBe(false);
  });

  it("enforces the 25% shrink guard on consolidated note/preference rewrites", () => {
    const before = "a".repeat(100);
    expect(checkDreamShrinkGuard(before, "a".repeat(80)).ok).toBe(true);
    expect(checkDreamShrinkGuard(before, "a".repeat(75)).ok).toBe(true);
    expect(checkDreamShrinkGuard(before, "a".repeat(74)).ok).toBe(false);
  });

  it.each([
    ["a clipped absolute prefix", "Keep /work/cache-next.", "/work/cache", "/work/cache"],
    ["a clipped absolute suffix", "Keep /work/legacy/cache.", "/legacy/cache", "/legacy/cache"],
    [
      "a clipped URL",
      "Read https://docs.invalid/runbooks/alpha-prev.",
      "https://docs.invalid/runbooks/alpha",
      "https://docs.invalid/runbooks/alpha",
    ],
    [
      "a clipped detail alongside a complete one",
      "Keep /root/work/cache and /work/new.",
      "/work/cache and /work/new",
      "/work/cache",
    ],
    ["a complete detail in an uncited row", "Keep /work/cache-next.", "/work/cache", "/work/cache"],
  ])("does not ground %s", (_, source, quote, detail) => {
    expect(
      verifyDreamClaim({
        text: `Use ${detail}.`,
        evidence: [quote],
        from: [1],
        ownerMessages: [source, "Keep /work/cache."],
      }),
    ).toEqual({
      ok: false,
      reason: `Detail "${detail}" does not appear in the cited owner quotes.`,
    });
  });

  it.each([
    [
      "a later complete occurrence",
      "Keep /work/cache-next. 📘 Keep /work/cache.",
      "/work/cache",
      "/work/cache",
    ],
    [
      "the complete detail in the same quote",
      "Keep /root/work/cache and /work/new.",
      "/work/cache and /work/new",
      "/work/new",
    ],
    ["a whole mixed-case path", "Notes: /work/Cache.", "/work/Cache", "/work/Cache"],
    ["a whole relative path", "Use src/mail.ts.", "src/mail.ts", "src/mail.ts"],
    [
      "a full URL with surrounding punctuation",
      "Read [https://docs.invalid/guide].",
      "https://docs.invalid/guide",
      "https://docs.invalid/guide",
    ],
  ])("grounds %s", (_, source, quote, detail) => {
    expect(
      verifyDreamClaim({
        text: `Use ${detail}.`,
        evidence: [quote],
        from: [1],
        ownerMessages: [source],
      }),
    ).toEqual({ ok: true });
  });

  it.each([
    ["src/mail.test.ts", "src/mail.test", false],
    ["src/mail.test.ts", "src/mail.test.ts", true],
    ["src/fixture.abcdefghijkl", "src/fixture.abcdefgh", false],
    ["src/fixture.abcdefghijkl", "src/fixture.abcdefghijkl", true],
  ] as const)("checks whole relative location %s vs %s", (full, detail, accepted) => {
    const result = verifyDreamClaim({
      text: `Keep ${detail}.`,
      evidence: [detail],
      from: [1],
      ownerMessages: [`Keep ${full}.`],
    });
    expect(result).toEqual(
      accepted
        ? { ok: true }
        : { ok: false, reason: `Detail "${detail}" does not appear in the cited owner quotes.` },
    );
  });

  it("grounds a relative path that occurs whole after a longer one", () => {
    expect(
      verifyDreamClaim({
        text: "Keep src/mail.test.",
        evidence: ["src/mail.test"],
        from: [1],
        ownerMessages: ["Keep src/mail.test.ts first. 📘 Then keep src/mail.test."],
      }),
    ).toEqual({ ok: true });
  });

  it("still checks the exact citation and declarative wording before location details", () => {
    for (const [source, from] of [
      ["Use /work/cache if approved.", [1]],
      ["Use /work/cache.", [2]],
    ] as const) {
      expect(
        verifyDreamClaim({
          text: "Use /work/cache.",
          evidence: ["/work/cache"],
          from,
          ownerMessages: [source],
        }),
      ).toEqual({
        ok: false,
        reason: "Evidence quote was not stated declaratively by the owner in the cited message.",
      });
    }
    expect(
      verifyDreamClaim({
        text: "Keep 20 notes in /work/cache.",
        evidence: ["10 notes in /work/cache"],
        from: [1],
        ownerMessages: ["Keep 10 notes in /work/cache-next."],
      }),
    ).toEqual({ ok: false, reason: 'Detail "20" does not appear in the cited owner quotes.' });
  });

  it("keeps only a fully attested location in the nightly proposal summary", () => {
    const complete = { from: [1], evidence: ["/work/new"] };
    const clipped = { from: [1], evidence: ["/work/cache"] };
    const parsed = parseDreamProposals(
      JSON.stringify({
        learned: [
          { text: "Use /work/cache.", ...clipped },
          { text: "Use /work/new.", ...complete },
        ],
        outdated: [{ target: "preferences.md", now: "Use /work/cache.", ...clipped }],
      }),
      ["Keep /work/cache-next and /work/new."],
    )!;
    const summary = formatVerifiedDreamSummary(parsed)!;
    expect(summary.split("\n").filter((line) => line.includes(" | Unverified proposal: "))).toEqual(
      ["- Cites [1] | Unverified proposal: Use /work/new."],
    );
    expect(parsed.rejected).toHaveLength(2);
  });

  it("validates citations, confidence bounds, outdated targets, and labels verified quotes vs unverified proposals", () => {
    const raw = JSON.stringify({
      learned: [
        {
          text: "Julio wants PR summaries under 100 words.",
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
      ],
    });
    const parsed = parseDreamProposals(raw, ownerMessages, new Set(["ops-runbook"]))!;
    expect(parsed.learned).toHaveLength(1);
    expect(parsed.outdated).toHaveLength(2);
    expect(parsed.ideas).toHaveLength(1);
    expect(parsed.rejected).toHaveLength(6);
    const summary = formatVerifiedDreamSummary(parsed)!;
    expect(summary).toContain("Full attested messages from Julio:");
    expect(summary).not.toContain("Verified owner quote:");
    expect(summary).toContain("Unverified proposal:");
    expect(summary).toContain('- [1] "My deployment budget is 250.');
    expect(summary).toContain('- [2] "I always want PR summaries under 100 words."');
    expect(summary).toContain(
      "Cites [2] | Unverified proposal: Julio wants PR summaries under 100 words.",
    );
    expect(summary).toContain("Target: ops-runbook | Cites [1]");
    expect(summary).toContain("Cites [1], [2] | Set up a daily PR summary routine.");
    expect(summary).not.toContain("unknown-note");
    expect(summary).not.toContain("Single-citation idea");

    // Idea-only wakes still carry their cited full attested messages, and drop clipped citations.
    const ideaOnly = parseDreamProposals(
      JSON.stringify({
        ideas: [
          { text: "Automate weekly ops digests.", from: [1, 2] },
          { text: "Should drop clipped citation.", from: [1, 4] },
        ],
      }),
      [...ownerMessages, "Long message whose closing caveat was clipped…"],
      new Set(),
    )!;
    expect(ideaOnly.ideas).toHaveLength(1);
    expect(ideaOnly.rejected).toHaveLength(1);
    const ideaOnlySummary = formatVerifiedDreamSummary(ideaOnly)!;
    expect(ideaOnlySummary).toContain("Full attested messages from Julio:");
    expect(ideaOnlySummary).toContain('- [1] "My deployment budget is 250.');
    expect(ideaOnlySummary).toContain('- [2] "I always want PR summaries under 100 words."');
    expect(ideaOnlySummary).toContain("Cites [1], [2] | Automate weekly ops digests.");
    expect(ideaOnlySummary).not.toContain("closing caveat was clipped");

    // 12 long messages cited across 11 proposals are deduplicated and stay well below the 120k cap.
    const longMessages = Array.from(
      { length: 12 },
      (_, idx) => `Project note ${idx + 1} stays concise. ${"details ".repeat(140)}`,
    );
    const allIndices = longMessages.map((_, idx) => idx + 1);
    const allQuotes = longMessages.map((_, idx) => `Project note ${idx + 1} stays concise.`);
    const bulkParsed = parseDreamProposals(
      JSON.stringify({
        learned: Array.from({ length: 6 }, (_, idx) => ({
          text: `Learned summary ${idx + 1} from project notes.`,
          from: allIndices,
          evidence: allQuotes,
          confidence: 0.9,
        })),
        outdated: Array.from({ length: 5 }, (_, idx) => ({
          target: "preferences.md",
          now: `Updated note ${idx + 1} from project notes.`,
          from: allIndices,
          evidence: allQuotes,
        })),
      }),
      longMessages,
      new Set(),
    )!;
    expect(bulkParsed.learned).toHaveLength(6);
    expect(bulkParsed.outdated).toHaveLength(5);
    const bulkSummary = formatVerifiedDreamSummary(bulkParsed)!;
    expect(bulkSummary.length).toBeLessThan(80_000);
    expect(bulkSummary.split("Project note 1 stays concise.").length - 1).toBe(1);

    // Prose wrapping an example JSON object must be rejected (strict JSON-only contract).
    expect(
      parseDreamProposals(
        `Here is an example JSON object:\n${raw}`,
        ownerMessages,
        new Set(["ops-runbook"]),
      ),
    ).toBeNull();
    // A standalone fenced JSON block with no surrounding prose is accepted.
    expect(
      parseDreamProposals(`\`\`\`json\n${raw}\n\`\`\``, ownerMessages, new Set(["ops-runbook"])),
    ).not.toBeNull();
  });
});
