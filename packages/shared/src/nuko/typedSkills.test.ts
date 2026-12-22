import {
  AssistantCitation,
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { serializeAssistantCitation } from "../assistantCitations.ts";
import { nukoInertSkills, nukoTypedSkills } from "./typedSkills.ts";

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
      "review",
      "plugin:ship",
      "deploy",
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
    expect(nukoTypedSkills({ text, context })).toEqual(["plan", "review", "lint"]);
  });
});

describe("nukoInertSkills", () => {
  const isSkill = (name: string) => ["review", "deploy"].includes(name);

  it("breaks only skills nobody typed", () => {
    expect(nukoInertSkills("$review, /deploy, $user, /deploy/app", ["review"], isSkill)).toBe(
      "$review, /\u2060deploy, $user, /deploy/app",
    );
  });

  it("changes nothing when the author is unknown", () => {
    expect(nukoInertSkills("$review", undefined, isSkill)).toBe("$review");
  });
});
