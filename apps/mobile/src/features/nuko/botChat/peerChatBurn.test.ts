import type { NukoPeerConversation } from "@t3tools/client-runtime/nuko/bot-peer-chat";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { BotIdentity } from "../../bots/useBotSenders";
import { dedupeGroupMembers, highBurnPeerKeys } from "./peerChatBurn";

const home = EnvironmentId.make("env-home");
const bot = { threadId: ThreadId.make("bot-self"), name: "Nico", avatar: null } as BotIdentity;
const now = Date.parse("2026-12-09T18:00:00Z");

function conversation(input: {
  readonly key: string;
  readonly group: boolean;
  readonly members: ReadonlyArray<string>;
  readonly minutesAgo: ReadonlyArray<number>;
}): NukoPeerConversation {
  const peer = {
    key: input.key,
    threadId: ThreadId.make(`${input.key}-thread`),
    ...(input.group
      ? {
          groupId: input.key,
          members: input.members.map((id) => ({ threadId: ThreadId.make(id), name: id })),
        }
      : {}),
  };
  return {
    peer,
    lastAt: new Date(now).toISOString(),
    messages: input.minutesAgo.map((minutes, index) => ({
      id: `${input.key}-${index}`,
      peer,
      direction: "from-peer" as const,
      text: "hi",
      createdAt: new Date(now - minutes * 60_000).toISOString(),
      runId: null,
      kind: "incoming" as const,
    })),
  };
}

describe("dedupeGroupMembers", () => {
  it("lists each member once and adds the chat's own Bot", () => {
    const members = [
      { threadId: ThreadId.make("a"), name: "A" },
      { threadId: ThreadId.make("a"), environmentId: home, name: "A again" },
    ];
    expect(dedupeGroupMembers(home, members, bot).map((member) => member.name)).toEqual([
      "A",
      "Nico",
    ]);
  });
});

describe("highBurnPeerKeys", () => {
  it("flags only group chats with 6+ posts in the last hour", () => {
    const busy = conversation({
      key: "group:busy",
      group: true,
      members: ["a"],
      minutesAgo: [1, 5, 10, 20, 30, 40],
    });
    const quiet = conversation({
      key: "group:quiet",
      group: true,
      members: ["a", "b"],
      minutesAgo: [5, 90],
    });
    const direct = conversation({
      key: "peer",
      group: false,
      members: [],
      minutesAgo: [1, 2, 3, 4, 5, 6, 7],
    });
    expect(
      highBurnPeerKeys({
        homeEnvironmentId: home,
        conversations: [quiet, direct, busy],
        bot,
        clockMs: now,
      }),
    ).toEqual(["group:busy"]);
    expect(
      highBurnPeerKeys({ homeEnvironmentId: home, conversations: [busy], bot: null, clockMs: now }),
    ).toEqual([]);
  });
});
