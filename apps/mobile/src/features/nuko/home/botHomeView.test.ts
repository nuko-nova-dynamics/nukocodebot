import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../../test-fixtures";
import { buildHomeBots } from "../../bots/homeBots";
import { nukoAvatarPlateColor, nukoBotRowView, nukoSplitChief } from "./botHomeView";

const local = EnvironmentId.make("local");
const bot = (id: string, botConfig: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  makeThreadShellFixture({
    environmentId: local,
    id: ThreadId.make(id),
    title: id,
    botConfig: { enabled: true, muteChildren: false, ...botConfig },
    ...extra,
  });

const rows = (threads: ReturnType<typeof bot>[]) =>
  buildHomeBots({ threads, environmentId: null, searching: false }).rows;

describe("nukoBotRowView", () => {
  it("marks a message the user has not opened, as the web sidebar does", () => {
    const [seen, unseen] = rows([
      bot(
        "seen",
        { messagedAt: "2026-11-29T08:00:00.000Z", messagePreview: "All good." },
        { lastVisitedAt: "2026-11-29T09:00:00.000Z" },
      ),
      bot(
        "unseen",
        { messagedAt: "2026-11-29T08:00:00.000Z", messagePreview: "Build failed." },
        { lastVisitedAt: "2026-11-29T07:00:00.000Z" },
      ),
    ]);
    expect(nukoBotRowView(seen!)).toMatchObject({
      unread: false,
      line: { kind: "preview", text: "All good." },
    });
    expect(nukoBotRowView(unseen!)).toMatchObject({
      unread: true,
      messagedAt: "2026-11-29T08:00:00.000Z",
    });
  });

  it("says a Bot waits on the user instead of its last message", () => {
    const [waiting] = rows([
      bot("waiting", { messagePreview: "Old news." }, { hasPendingUserInput: true }),
    ]);
    expect(nukoBotRowView(waiting!).line).toEqual({ kind: "needs-you", count: 1 });
  });
});

describe("nukoSplitChief", () => {
  it("takes the chief out of the rows and keeps the others in order", () => {
    const split = nukoSplitChief(rows([bot("a", {}), bot("chief", { chief: true }), bot("b", {})]));
    expect(split.chief?.bot.title).toBe("chief");
    expect(split.others.map((row) => row.bot.title)).toEqual(["a", "b"]);
  });
});

describe("nukoAvatarPlateColor", () => {
  it("gives a Bot that matches the background the opposite tone, and others their own wash", () => {
    expect(nukoAvatarPlateColor("#f4f4f4", "light")).toBe("#2b2b2e");
    expect(nukoAvatarPlateColor("#f4f4f4", "dark")).toBe("#f4f4f433");
    expect(nukoAvatarPlateColor("#8b5cf6", "light")).toBe("#8b5cf624");
  });
});
