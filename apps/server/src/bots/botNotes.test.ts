import { describe, expect, it } from "@effect/vitest";

import {
  BOT_WIKI_INDEX_MAX_BYTES,
  BOT_WIKI_INDEX_MAX_LINES,
  buildBotWikiIndex,
  extractWikiLinks,
  isNoteExpired,
  lintBotWiki,
  parseNote,
  serializeNote,
} from "./botNotes.ts";

describe("bot notes", () => {
  it("round-trips a note, flattening header values to one line", () => {
    const text = serializeNote({
      title: "Release\nplan",
      summary: "What ships  in 2.1",
      body: "- tag on Friday",
    });
    expect(parseNote("release", text)).toEqual({
      title: "Release plan",
      summary: "What ships in 2.1",
      body: "- tag on Friday\n",
    });
  });

  it("round-trips an optional until date and checks expiry", () => {
    const text = serializeNote({
      title: "Launch freeze",
      summary: "Hold merges during freeze",
      until: "2026-12-05",
      body: "No deploys.",
    });
    const parsed = parseNote("freeze", text);
    expect(parsed.until).toBe("2026-12-05");
    expect(isNoteExpired(parsed, Date.parse("2026-12-06T11:59:59Z"))).toBe(false);
    expect(isNoteExpired(parsed, Date.parse("2026-12-06T12:00:00Z"))).toBe(true);
  });

  it("reads a hand-written file without a header as body, titled by its slug", () => {
    expect(parseNote("scratch", "# Ideas\n---\nnot a header\n")).toEqual({
      title: "scratch",
      summary: "",
      body: "# Ideas\n---\nnot a header\n",
    });
  });

  it("round-trips interlinked wiki frontmatter fields and extracts [[slug]] links", () => {
    const text = serializeNote({
      title: "Deploy Runbook",
      summary: "Canary rollout procedure for Railway",
      triggers: ["deploy", "canary rollout"],
      entities: ["Railway", "api-gateway"],
      links: ["rollback-playbook"],
      aliases: ["release runbook"],
      supersedes: ["legacy-deploy"],
      verifiedAt: "2026-12-10",
      body: "See [[rollback-playbook]] and [[ci-gates|CI Gates]] before shipping.",
    });
    const parsed = parseNote("deploy-runbook", text);
    expect(parsed.triggers).toEqual(["deploy", "canary rollout"]);
    expect(parsed.entities).toEqual(["Railway", "api-gateway"]);
    expect(parsed.links).toEqual(["rollback-playbook"]);
    expect(parsed.aliases).toEqual(["release runbook"]);
    expect(parsed.supersedes).toEqual(["legacy-deploy"]);
    expect(parsed.verifiedAt).toBe("2026-12-10");
    expect(extractWikiLinks(parsed.body)).toEqual(["rollback-playbook", "ci-gates"]);
  });

  it("bounds generated INDEX.md strictly under 200 lines and 25 KB", () => {
    const notes = Array.from({ length: 260 }, (_, idx) => ({
      slug: `note-${String(idx).padStart(3, "0")}`,
      title: `Concept Page ${idx}`,
      summary: `Concise operational guidance for concept ${idx} with key verification notes.`,
      triggers: [`trigger-${idx}`, `topic-${idx}`],
      links: idx > 0 ? [`note-${String(idx - 1).padStart(3, "0")}`] : undefined,
      body: "Details.",
      updatedAt: `2026-12-01T00:${String(idx % 60).padStart(2, "0")}:00.000Z`,
    }));
    const index = buildBotWikiIndex(notes);
    const lines = index.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(BOT_WIKI_INDEX_MAX_LINES);
    expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(BOT_WIKI_INDEX_MAX_BYTES);
    expect(index).toContain("more note(s) omitted");
  });

  it("detects Borges-Map bloat, broken links, duplicate concept aliases, and orphans", () => {
    const report = lintBotWiki(
      [
        {
          slug: "deploy",
          title: "Deploy Policy",
          summary: "How we deploy",
          triggers: ["deploy"],
          links: ["missing-note"],
          body: "x".repeat(900),
        },
        {
          slug: "deploy-v2",
          title: "Release Notes",
          aliases: ["Deploy Policy"],
          summary: "Duplicate concept",
          triggers: ["release"],
          body: "Short.",
        },
        {
          slug: "unlinked-scratch",
          title: "Random Scratch",
          summary: "Nobody links or triggers this",
          body: "Some notes.",
        },
      ],
      { sourceCharsBySlug: { deploy: 1_000 }, maxAbstractionRatio: 0.75 },
    );
    expect(report.ok).toBe(false);
    const kinds = new Set(report.issues.map((i) => i.kind));
    expect(kinds.has("borges_map_bloat")).toBe(true);
    expect(kinds.has("broken_link")).toBe(true);
    expect(kinds.has("duplicate_concept")).toBe(true);
    expect(kinds.has("orphan_note")).toBe(true);
  });
});
