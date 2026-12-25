import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { nukoAppendText, nukoInertSkills } from "@t3tools/shared/nuko/typedSkills";
import { describe, expect, it } from "vite-plus/test";

import { makeClaudeUserMessage } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  nukoMessagePrompt,
  nukoMessageSkills,
  nukoRunsAsCommand,
  nukoSkillRanges,
} from "./messageSkills.ts";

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

describe("a message that comes back because another agent stopped the turn", () => {
  const cut = (text: string) =>
    ({
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      nukoCutByAgent: true,
    }) as const;

  it.each(["$review the patch", "Look at the patch with $review"])(
    "still starts its skill and carries the warning: %s",
    (text) => {
      const prompt = nukoMessagePrompt(bot, cut(text));
      const sent = {
        text: prompt,
        nukoTypedSkills: ["$review"],
        ...nukoSkillRanges(text, [], prompt),
      };
      expect(nukoInertSkills(prompt, sent, (name) => name === "review")).toBe(prompt);
      expect(prompt.startsWith(`${text}\n\n`)).toBe(true);
      expect(prompt).toContain("check before you send, pay, post, merge or repeat anything");
    },
  );

  it("leaves the app's own controls as they are", () => {
    expect(nukoMessagePrompt(bot, cut("/goal ship it"))).toBe("/goal ship it");
  });
});

it("keeps only the author's mention when history, recall and a goal surround it", () => {
  const history = "Earlier: /deploy old\n\nUser message:\n";
  const own = "/deploy now";
  const prompt = `${own}\n\nRecalled: /deploy it`;
  const sent = nukoAppendText(
    {
      text: history + prompt,
      nukoTypedSkills: ["/deploy"],
      ...nukoSkillRanges(own, [], prompt, history),
    },
    `${history}${prompt}\n\nThe goal is: /deploy all`,
  );
  expect(nukoInertSkills(sent.text, sent, (name) => name === "deploy")).toBe(
    "Earlier: /\u2060deploy old\n\nUser message:\n/deploy now\n\nRecalled: /\u2060deploy it\n\nThe goal is: /\u2060deploy all",
  );
});

it.each(AdapterHarness.NUKO_SHORT_TURNS)(
  "gives Claude only the author's own command and words among added commands, turn $id: $message",
  ({ message, recalled, text, options }) => {
    const skills = new Map(
      ["goal", "plan"]
        .filter((name) => options.nukoTypedSkills.includes(`$${name}`))
        .map((name) => [name, { path: `/skills/${name}/SKILL.md` }]),
    );
    const { content } = makeClaudeUserMessage({
      text,
      skills,
      nukoAddedLength: options.nukoAddedLength,
    }).message;
    const blocks =
      typeof content === "string"
        ? [content]
        : content.map((block) => (block.type === "text" ? block.text : ""));
    const last = message.lastIndexOf("$goal") > message.lastIndexOf("$plan") ? "$goal" : "$plan";
    const typed = skills.size === 0 ? undefined : message.slice(message.lastIndexOf(last));
    expect(blocks.at(-1)).toBe(
      typed === undefined
        ? text
        : typed.replace(/^\$(goal|plan)(?=\S)/u, "/$1 ").replace(/^\$/u, "/"),
    );
    expect(blocks.join("\n")).toContain(recalled);
  },
);
