import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotMentionSends } from "./botMentions.ts";

const homeServer = EnvironmentId.make("env-home-server");
const mac = EnvironmentId.make("env-mac");
const film = ThreadId.make("thread-film");
const nico = ThreadId.make("bot-nico");
const acme = ThreadId.make("bot-acme");
const reviewThread = ThreadId.make("thread-review");

const shell = (id: ThreadId, title: string, bot: boolean) => ({
  id,
  title,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  archivedAt: null,
  botConfig: bot ? { enabled: true } : null,
  lineage: { parentThreadId: null },
});
const shells = new Map([
  [`${homeServer}/${nico}`, shell(nico, "Nico", true)],
  [`${mac}/${acme}`, shell(acme, "Acme", true)],
  [`${mac}/${reviewThread}`, shell(reviewThread, "Review", false)],
]);
const record = (environmentId: EnvironmentId, threadId: ThreadId, title: string) => ({
  version: 1,
  contextId: `context-${threadId}`,
  label: title,
  kind: "thread",
  environmentId,
  threadId,
  title,
});
const shellOf = (environmentId: EnvironmentId, threadId: ThreadId) =>
  shells.get(`${environmentId}/${threadId}`) ?? null;

describe("nukoBotMentionSends", () => {
  it("sends the person's words to each mentioned Bot, on its machine, with a link back", () => {
    const sends = nukoBotMentionSends({
      records: [
        record(homeServer, nico, "Nico"),
        record(homeServer, nico, "Nico"),
        record(mac, reviewThread, "Review"),
        { kind: "file", id: "file-1", path: "README.md" },
      ],
      shellOf,
      from: { environmentId: mac, threadId: film, title: "Launch film" },
      messageId: "message-1",
      text: "[Nico](t3-context://v1/thread/bot-nico) can the GPU box render tonight?",
    });
    expect(sends).toEqual([
      {
        environmentId: homeServer,
        threadId: nico,
        messageId: "message-1:mention:bot-nico",
        text: "Mentioned you in [Launch film](t3-thread://v2/env-mac/thread-film):\n\n[Nico](t3-context://v1/thread/bot-nico) can the GPU box render tonight?",
        runtimeMode: "full-access",
        interactionMode: "default",
        context: {
          version: 1,
          records: [record(homeServer, nico, "Nico"), record(mac, reviewThread, "Review")],
        },
      },
    ]);

    // Omits the Bot whose own chat the message was written in.
    expect(
      nukoBotMentionSends({
        records: [record(homeServer, nico, "Nico"), record(mac, acme, "Acme")],
        shellOf,
        from: { environmentId: homeServer, threadId: nico, title: "Nico" },
        messageId: "message-2",
        text: "Ask Acme too",
      }).map((send) => send.threadId),
    ).toEqual([acme]);
  });

  it("in a Bot's chat, sends only to a Bot the message opens with", () => {
    const send = (text: string) =>
      nukoBotMentionSends({
        records: [record(mac, acme, "Acme")],
        shellOf,
        from: { environmentId: homeServer, threadId: nico, title: "Nico", isBot: true },
        messageId: "message-3",
        text,
      }).map((mention) => mention.threadId);
    const chip = formatComposerContextReference({
      kind: "thread",
      contextId: ComposerContextId.make(`context-${acme}`),
      label: "Acme",
    });
    expect(send(`ask ${chip} to check the deploy`)).toEqual([]);
    expect(send(`${chip} what's the deploy status?`)).toEqual([acme]);
    const reply = formatComposerContextReference({
      kind: "response",
      contextId: ComposerContextId.make("context-reply"),
      label: "Earlier answer",
    });
    expect(send(`${reply} ${chip} and you?`)).toEqual([acme]);
  });
});
