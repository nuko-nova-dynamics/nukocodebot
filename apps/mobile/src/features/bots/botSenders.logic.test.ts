import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoSenderBot } from "@t3tools/contracts/bots";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { botSenderRefs } from "./botSenders.logic";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const sender = ThreadId.make("nico");
const avatar = { shape: "cat", color: "#ff8800" } as const;

const fromLinkedBot: ThreadFeedEntry = {
  type: "message",
  id: "m1",
  createdAt: "2026-11-30T12:00:00Z",
  message: {
    id: MessageId.make("m1"),
    role: "user",
    text: "Done with the report.",
    attachments: [],
    runId: null,
    streaming: false,
    visibility: "local",
    sourceThreadId: ThreadId.make("chief"),
    createdAt: "2026-11-30T12:00:00Z",
    updatedAt: "2026-11-30T12:00:00Z",
    linkedSender: { environmentId: there, threadId: sender, title: "Nico", nukoBot: { avatar } },
  },
};

describe("a message from a Bot on a linked server", () => {
  it("shows as that Bot when this phone has no shell for its thread", () => {
    const [ref] = botSenderRefs(here, [fromLinkedBot]);
    expect(ref?.slice(0, 2)).toEqual([there, sender]);
    expect(nukoSenderBot(undefined, ref![2])).toEqual({ threadId: sender, name: "Nico", avatar });
  });

  it("stays that Bot beside a later message from it that does not say so", () => {
    const later = structuredClone(fromLinkedBot) as Extract<ThreadFeedEntry, { type: "message" }>;
    const { nukoBot: _bot, ...unmarked } = later.message.linkedSender!;
    const refs = botSenderRefs(here, [
      fromLinkedBot,
      { ...later, message: { ...later.message, linkedSender: unmarked } },
    ]);
    expect(refs).toHaveLength(1);
    expect(refs[0]![2]).toEqual({ threadId: sender, name: "Nico", avatar });
  });

  it("follows the sender's shell when this phone has one", () => {
    const [ref] = botSenderRefs(here, [fromLinkedBot]);
    const shell = { id: sender, title: "Nico", botConfig: null };
    expect(nukoSenderBot(shell, ref![2])).toBeNull();
  });
});
