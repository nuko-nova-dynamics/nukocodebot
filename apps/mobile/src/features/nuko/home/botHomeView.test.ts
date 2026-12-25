import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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

const messaged = { messagedAt: "2026-12-06T03:58:00.000Z", messagePreview: "v7 is up" };

describe("nukoBotRowView", () => {
  it("prioritizes needs-you over unread while keeping the message preview", () => {
    const [waiting] = rows([bot("waiting", messaged, { hasPendingUserInput: true })]);
    expect(nukoBotRowView(waiting!)).toMatchObject({
      mark: { kind: "needs-you", count: 1 },
      preview: "v7 is up",
      previewByUser: false,
      at: messaged.messagedAt,
      unread: false,
    });
  });

  it("shows the chat's newest line mid-turn, marked when the user wrote it", () => {
    const steer = { at: "2026-12-06T03:54:00.000Z", text: "ehhh sooo", byUser: true };
    const [idle] = rows([
      bot(
        "captain",
        { ...messaged, chatLine: steer },
        {
          latestRun: {
            runId: "run-1",
            status: "running",
            requestedAt: null,
            startedAt: "2026-12-06T03:50:00.000Z",
            completedAt: null,
            assistantMessageId: null,
          },
        },
      ),
    ]);
    const working = { ...idle!, status: { ...idle!.status, state: "working" as const } };
    // The run's end stamp never outranks the line's own time.
    expect(nukoBotRowView(working)).toMatchObject({
      working: true,
      preview: "ehhh sooo",
      previewByUser: true,
      at: steer.at,
    });
  });

  it("says a Bot's worker failed until the user opens it", () => {
    const captain = bot("captain", messaged, { lastVisitedAt: "2026-12-06T05:00:00.000Z" });
    const broken = (lastVisitedAt: string | null) =>
      makeThreadShellFixture({
        environmentId: local,
        id: ThreadId.make("broken"),
        groupedUnderThreadId: captain.id,
        lastVisitedAt,
        latestRun: {
          runId: "run-1",
          status: "failed",
          requestedAt: null,
          startedAt: "2026-12-06T04:00:00.000Z",
          completedAt: "2026-12-06T04:01:00.000Z",
          assistantMessageId: null,
        },
      } as unknown as Parameters<typeof makeThreadShellFixture>[0]);
    const waiting = bot("captain", messaged, { hasPendingUserInput: true });
    expect(nukoBotRowView(rows([waiting, broken(null)])[0]!)).toMatchObject({
      mark: { kind: "needs-you", count: 1 },
      unseenFailedWorkers: 1,
    });
    expect(nukoBotRowView(rows([captain, broken("2026-12-06T04:30:00.000Z")])[0]!)).toMatchObject({
      mark: null,
      unseenFailedWorkers: 0,
    });
  });

  it("keeps the time but no words when the server withheld the line", () => {
    const [quiet] = rows([bot("quiet", { chatLine: { at: "2026-12-06T04:00:00.000Z" } })]);
    expect(nukoBotRowView(quiet!)).toMatchObject({
      preview: null,
      at: "2026-12-06T04:00:00.000Z",
    });
    const [fresh] = rows([bot("fresh", {})]);
    expect(nukoBotRowView(fresh!)).toMatchObject({ preview: null, at: null });
  });
});
