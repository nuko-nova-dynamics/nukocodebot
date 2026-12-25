import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoAnsweredPastCard,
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

  it("leaves a worker's finished run to its Bot, while its failure still notifies", () => {
    const finished = (owner: NotifyThread) =>
      nukoPresentsWith(worker, () => owner, "completion", "ready", noon);
    expect(finished(bot())).toBe(false);
    expect(presents(worker, bot(), "failed")).toBe(true);
    expect(finished(bot({ archivedAt: "2026-11-28T16:00:00.000Z" }))).toBe(true);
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
  it("names the Bot for its own approval and question, and leaves other threads alone", () => {
    const named = { id: "bot", lineage: { parentThreadId: null }, botConfig: {}, title: "Nico" };
    const plain = {
      id: "worker",
      lineage: { parentThreadId: null },
      botConfig: null,
      title: "Fix",
    };
    expect(nukoBotMessageWords(named, "input", "approval")).toEqual({
      kind: "approval",
      bot: "Nico",
    });
    expect(nukoBotMessageWords(named, "input", "input")).toEqual({ kind: "question", bot: "Nico" });
    expect(nukoBotMessageWords(named, "input", "failed")).toBeNull();
    expect(nukoBotMessageWords(plain, "input", "approval")).toBeNull();
  });
});

describe("nukoAnsweredPastCard", () => {
  it("counts only what a turn after the card's wrote", () => {
    const at = (second: number) => DateTime.makeUnsafe(noon + second * 1_000);
    const answered = (turnStarted: number, messaged: number) =>
      nukoAnsweredPastCard({
        botConfig: {
          enabled: true,
          muteChildren: false,
          messagedAt: DateTime.formatIso(at(messaged)),
        },
        latestRunStartedAt: at(turnStarted),
        pendingRuntimeRequest: {
          id: "card",
          kind: "user_input",
          createdAt: at(10),
          blocking: false,
        },
      } as OrchestrationV2ThreadShell);
    expect({
      cardsOwnTurn: answered(5, 12),
      laterAnswer: answered(20, 25),
      laterSilentTurn: answered(20, 12),
    }).toEqual({ cardsOwnTurn: false, laterAnswer: true, laterSilentTurn: false });
  });
});
