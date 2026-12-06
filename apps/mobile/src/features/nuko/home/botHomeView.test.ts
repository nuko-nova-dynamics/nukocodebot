import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../../test-fixtures";
import { buildHomeBots } from "../../bots/homeBots";
import { nukoBotRowView } from "./botHomeView";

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
  it("prioritizes needs-you over unread while keeping the message preview", () => {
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

  it("shows a working Bot's active task and run start time, omitting stale preview when idle", () => {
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
