import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../../test-fixtures";
import { buildHomeBots } from "../../bots/homeBots";
import { nukoAvatarPlateColor, nukoBotRowView } from "./botHomeView";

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
    expect(nukoBotRowView(seen!)).toMatchObject({ unread: false, preview: "All good." });
    expect(nukoBotRowView(unseen!)).toMatchObject({
      unread: true,
      at: "2026-11-29T08:00:00.000Z",
    });
  });

  it("puts a Bot waiting on the user before its last message, which stays, and drops unread", () => {
    const [waiting] = rows([
      bot(
        "waiting",
        { messagedAt: "2026-11-29T08:00:00.000Z", messagePreview: "Old news." },
        { hasPendingUserInput: true },
      ),
    ]);
    expect(nukoBotRowView(waiting!)).toMatchObject({
      mark: { kind: "needs-you", count: 1 },
      preview: "Old news.",
      unread: false,
    });
  });
});

describe("nukoBotRowView for a working Bot", () => {
  it("says what it is doing and when its turn started, even before it ever wrote", () => {
    const [idle] = rows([
      bot(
        "captain",
        { messagePreview: "Old news." },
        {
          latestRun: {
            runId: "run-1",
            status: "running",
            requestedAt: null,
            startedAt: "2026-11-29T08:00:00.000Z",
            completedAt: null,
            assistantMessageId: null,
          },
        },
      ),
    ]);
    const working = { ...idle!, status: { ...idle!.status, state: "working" as const } };
    expect(nukoBotRowView(working, "Running vp test")).toMatchObject({
      working: true,
      preview: "Running vp test",
      at: "2026-11-29T08:00:00.000Z",
    });
    expect(nukoBotRowView(working).preview).toBeNull();
  });
});

describe("nukoAvatarPlateColor", () => {
  it("gives a Bot that matches the background the opposite tone, and others their own wash", () => {
    expect(nukoAvatarPlateColor("#f4f4f4", "light")).toBe("#2b2b2e");
    expect(nukoAvatarPlateColor("#f4f4f4", "dark")).toBe("#f4f4f433");
    expect(nukoAvatarPlateColor("#8b5cf6", "light")).toBe("#8b5cf624");
  });
});
