import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeClaudeUserMessage } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { nukoMessageSkills, nukoRunsAsCommand, nukoSkillRanges } from "./messageSkills.ts";

const bot = {
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("thread:bot"),
  },
  botConfig: { enabled: true, muteChildren: false },
} as const;
const fromServer = (text: string) =>
  ({ text, attachments: [], createdBy: "agent", creationSource: "server" }) as const;

describe("a server message in a Bot's thread", () => {
  it("keeps the app's own controls and drops everything else", () => {
    expect(nukoMessageSkills(bot, fromServer("/compact"))).toEqual(["/compact"]);
    expect(nukoMessageSkills(bot, fromServer("/goal ship it with $review"))).toEqual(["/goal"]);
    expect(nukoRunsAsCommand(bot, fromServer("/compact"))).toBe(true);
    expect(nukoMessageSkills(bot, fromServer("/review the diff"))).toEqual([]);
    expect(nukoRunsAsCommand(bot, fromServer("/review the diff"))).toBe(false);
    expect(nukoRunsAsCommand({ ...bot, botConfig: null }, fromServer("/review it"))).toBe(true);
  });
});

describe("quoted and added text on Claude", () => {
  const skills = new Map([["review", { path: "/skills/review/SKILL.md" }]]);
  const message = "$review the patch, quoted: $review old task";

  it.each(["", "  \n", " \n\nRecalled: $review it.", " \n\nRecalled: $review it. \n"])(
    "is found in the same place when the prompt ends in %j",
    (end) => {
      const prompt = `${message}${end}`;
      const ranges = nukoSkillRanges(message, [message.lastIndexOf("$")], prompt);
      for (const text of [prompt, prompt.trimEnd()]) {
        const { content } = makeClaudeUserMessage({ text, skills, ...ranges }).message;
        expect(content.at(-1)).toEqual({
          type: "text",
          text: "/review the patch, quoted: $review old task",
        });
      }
    },
  );
});
