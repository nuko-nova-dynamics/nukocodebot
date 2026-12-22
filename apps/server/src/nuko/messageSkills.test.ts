import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nukoMessageSkills, nukoRunsAsCommand } from "./messageSkills.ts";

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
    expect(nukoMessageSkills(bot, fromServer("/compact"))).toEqual(["compact"]);
    expect(nukoMessageSkills(bot, fromServer("/goal ship it with $review"))).toEqual(["goal"]);
    expect(nukoRunsAsCommand(bot, fromServer("/compact"))).toBe(true);
    expect(nukoMessageSkills(bot, fromServer("/review the diff"))).toEqual([]);
    expect(nukoRunsAsCommand(bot, fromServer("/review the diff"))).toBe(false);
    expect(nukoRunsAsCommand({ ...bot, botConfig: null }, fromServer("/review it"))).toBe(true);
  });
});
