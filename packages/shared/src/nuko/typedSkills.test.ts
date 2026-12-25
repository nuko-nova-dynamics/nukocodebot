import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { serializeAssistantCitation } from "../assistantCitations.ts";
import {
  type NukoAuthoredMentions,
  nukoInertSkills,
  nukoTypedSkills,
  nukoWithQuotedMentions,
} from "./typedSkills.ts";

const citation = Schema.decodeSync(AssistantCitation)({
  version: 1,
  environmentId: "env",
  threadId: "thread",
  messageId: "message",
  text: "Run $deploy next",
  start: 0,
  end: 16,
  prefix: "",
  suffix: "",
  comment: "do $review instead",
});

describe("nukoTypedSkills", () => {
  it("finds what the author typed, in any currency and mid-sentence", () => {
    expect(nukoTypedSkills({ text: "ok, €review it, then $plugin:ship. And /deploy" })).toEqual([
      "$review",
      "$plugin:ship",
      "/deploy",
    ]);
    expect(nukoTypedSkills({ text: "read /src/review and src/deploy for $20" })).toEqual([]);
  });

  it("leaves out quotes and chip labels but keeps the comment on them", () => {
    const text = `$plan [$ship it](t3-context://v1/review-comment/ctx_1) ${serializeAssistantCitation(citation)}`;
    const context: OrchestrationMessageContext = {
      records: [
        {
          kind: "review-comment",
          contextId: ComposerContextId.make("ctx_1"),
          label: "$ship it",
          sectionId: "section",
          sectionTitle: "Diff",
          filePath: "a.sh",
          startIndex: 0,
          endIndex: 1,
          rangeLabel: "L1",
          text: "use $lint here",
          diff: "+ run $rollback",
        },
      ],
    } as never;
    expect(nukoTypedSkills({ text, context })).toEqual(["$plan", "$review", "$lint"]);
  });
});

describe("nukoInertSkills", () => {
  const inert = (text: string, message: Partial<NukoAuthoredMentions>) =>
    nukoInertSkills(text, { text, ...message }, (name) => ["review", "deploy"].includes(name));

  it("tells what the author typed from the same name in quoted and added text", () => {
    const { text, quotedAt } = nukoWithQuotedMentions(
      (quote) => `Explain /deploy ${quote("/deploy old $deploy old")}`,
    );
    const prompt = `${text}\n\nRecalled: /deploy it`;
    expect(
      inert(prompt, {
        nukoTypedSkills: ["/deploy"],
        nukoAddedLength: prompt.length - text.length,
        nukoQuotedMentions: quotedAt.map((at) => prompt.length - at),
      }),
    ).toBe("Explain /deploy /\u2060deploy old $\u2060deploy old\n\nRecalled: /\u2060deploy it");
  });

  it("breaks only skills nobody typed", () => {
    expect(inert("$review, /deploy, $user, /deploy/app", { nukoTypedSkills: ["$review"] })).toBe(
      "$review, /\u2060deploy, $user, /deploy/app",
    );
    expect(inert("[$HOME](https://example.org/docs)", { nukoTypedSkills: [] })).toBe(
      "[$HOME](https://example.org/docs)",
    );
  });

  it("breaks a command that touches a quote or bracket, but no path, link or closing tag", () => {
    const quoted = `"/deploy it" '/deploy' “/deploy” (/deploy) [/deploy]`;
    expect(inert(quoted, { nukoTypedSkills: [] })).toBe(
      quoted.replaceAll("/deploy", "/\u2060deploy"),
    );
    const plain = `"/deploy/app" (/tmp) [a](/deploy) <a href="/deploy">b</deploy> src/deploy "/srv"`;
    expect(inert(plain, { nukoTypedSkills: [] })).toBe(plain);
  });

  it("breaks a dotted name only when that whole name is a skill", () => {
    const text =
      "/git.review it, /git.review. /git, $git.other, /git.config/file, /git.review/a.md";
    expect(
      nukoInertSkills(text, { text, nukoTypedSkills: [] }, (name) => name === "git.review"),
    ).toBe(
      text.replace("/git.review it, /git.review.", "/\u2060git.review it, /\u2060git.review."),
    );
  });

  it("leaves a path alone whose first part has a dot, also when any name may be a command", () => {
    const text = "cat /acme.config/file and /name.ext/more";
    for (const isSkill of [(name: string) => name === "acme", () => true]) {
      expect(nukoInertSkills(text, { text, nukoTypedSkills: [] }, isSkill)).toBe(text);
    }
  });

  it("changes nothing when the author is unknown", () => {
    expect(inert("$review", {})).toBe("$review");
  });
});
