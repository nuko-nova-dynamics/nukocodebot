import { describe, expect, it } from "vite-plus/test";

import {
  nukoBotMessageWords,
  type NotifyThread,
  nukoPresentsWith,
} from "./threadNotifications.logic";

const noon = Date.parse("2026-11-28T17:00:00.000Z");
const bot = (extra: Partial<NotifyThread> = {}): NotifyThread => ({
  id: "bot",
  lineage: { parentThreadId: null },
  botConfig: { notifications: { question: "list" } },
  archivedAt: null,
  ...extra,
});
const worker: NotifyThread = {
  id: "worker",
  lineage: { parentThreadId: null },
  botConfig: null,
  groupedUnderThreadId: "bot",
};
const presents = (thread: NotifyThread, owner: NotifyThread | undefined, status: string) =>
  nukoPresentsWith(thread, () => owner, "input", status, noon);

describe("nukoPresentsWith", () => {
  it("leaves a worker's approval to its needs-you row while its Bot is live", () => {
    expect(presents(worker, bot(), "approval")).toBe(false);
    expect(presents(worker, bot(), "input")).toBe(false);
  });

  it("treats an archived Bot as gone, so its worker's requests notify as before", () => {
    const archived = bot({ archivedAt: "2026-11-28T16:00:00.000Z" });
    expect(presents(worker, archived, "approval")).toBe(true);
    expect(presents(worker, archived, "input")).toBe(true);
  });

  it("raises nothing for a standby's stand-in, and treats one as no Bot for a worker", () => {
    const standIn = bot({ botConfig: { standbyOf: { botThreadId: "home-bot" } } });
    expect(nukoPresentsWith(standIn, () => undefined, "completion", "ready", noon)).toBe(false);
    expect(presents(worker, standIn, "approval")).toBe(true);
  });
});

describe("nukoBotMessageWords", () => {
  const nico = {
    id: "bot",
    title: "Nico",
    lineage: { parentThreadId: null },
    botConfig: { messagePreview: "The update cleared itself at 4:35 PM ET." },
  };

  it("names the Bot and shows the start of its message", () => {
    expect(nukoBotMessageWords(nico, "completion")).toEqual({
      title: "Nico",
      body: "The update cleared itself at 4:35 PM ET.",
    });
    expect(nukoBotMessageWords({ ...nico, botConfig: {} }, "completion")).toEqual({
      title: "Nico",
      body: null,
    });
  });

  it("leaves worker threads and a Bot's questions to the usual wording", () => {
    expect(nukoBotMessageWords({ ...nico, botConfig: null }, "completion")).toBeNull();
    expect(nukoBotMessageWords(nico, "input")).toBeNull();
  });
});
