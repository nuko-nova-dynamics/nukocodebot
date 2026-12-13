import { createMemoryHistory } from "@tanstack/react-router";
import {
  MessageId,
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests, updateClientSettings } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

function buildSystemActivityFixture(): FakeThread {
  const base = threadWithHistory("bot-nico-sys", 1);
  const at = (minute: number) =>
    DateTime.makeUnsafe(Date.parse(`2026-12-09T20:${String(minute).padStart(2, "0")}:00.000Z`));
  const rHuman = RunId.make("run-human");
  const rFlush = RunId.make("run-flush");
  const rCompact = RunId.make("run-compact");
  const rResume = RunId.make("run-resume");
  const rFollowup = RunId.make("run-followup");

  const makeRun = (
    runId: RunId,
    ordinal: number,
    userMessageId: string,
    minute: number,
  ): OrchestrationV2Run => ({
    ...base.runs[0]!,
    id: runId,
    ordinal,
    userMessageId: MessageId.make(userMessageId),
    startedAt: at(minute),
    completedAt: at(minute + 1),
  });

  const baseItem = (runId: RunId, id: string, ordinal: number, minute: number) => ({
    id: TurnItemId.make(id),
    threadId: base.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    ordinal,
    status: "completed" as const,
    startedAt: at(minute),
    completedAt: at(minute),
    updatedAt: at(minute),
  });

  const flushId = `pre-compact-flush:${base.id}:${rHuman}`;
  const compactId = `idle-compact:${base.id}:${rFlush}`;
  const resumeId = `limit-resume:${base.id}:1`;

  const items: OrchestrationV2TurnItem[] = [
    {
      ...baseItem(rHuman, "item-julio-1", 0, 10),
      type: "user_message",
      messageId: MessageId.make("msg-julio-1"),
      text: "Check if the nightly release build is green.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rHuman, "item-nico-reply-1", 1, 11),
      type: "assistant_message",
      messageId: MessageId.make("msg-nico-reply-1"),
      text: "All checks passed on main. Ready for the evening batch.",
      streaming: false,
    },
    {
      ...baseItem(rFlush, "item-flush-prompt", 2, 24),
      type: "user_message",
      messageId: MessageId.make(flushId),
      text: "[Pre-compaction memory flush, from Nuko]\nThis chat is about to compact while the prompt cache is warm. Save any durable facts, decisions, or preferences from recent turns using t3_bot_remember or t3_bot_note_write. Do not call send_to_user or message Alex. When done, reply FLUSHED.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rFlush, "item-flush-memory", 3, 24),
      type: "dynamic_tool",
      toolName: "mcp__t3-code__t3_bot_remember",
      title: "Remember",
      input: { text: "Releases go out in batches every few hours." },
      output: {
        nukoChat: {
          kind: "memory",
          memory: "own",
          text: "Releases go out in batches every few hours.",
        },
      },
    },
    {
      ...baseItem(rFlush, "item-flush-reply", 4, 24),
      type: "assistant_message",
      messageId: MessageId.make("msg-flush-reply"),
      text: "FLUSHED",
      streaming: false,
    },
    {
      ...baseItem(rCompact, "item-compact-prompt", 5, 25),
      type: "user_message",
      messageId: MessageId.make(compactId),
      text: "/compact",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      idleCompaction: "beforeCacheExpires",
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rResume, "item-resume-prompt", 6, 30),
      type: "user_message",
      messageId: MessageId.make(resumeId),
      text: "Continue where you left off.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rFollowup, "item-send-user", 7, 35),
      type: "dynamic_tool",
      toolName: "mcp__t3-code__send_to_user",
      title: "Send to user",
      input: { message: "The 4:00 PM ET release batch is ready whenever you want it." },
      output: { sentMessage: "The 4:00 PM ET release batch is ready whenever you want it." },
    },
  ];

  return {
    ...base,
    title: "Nico",
    botConfig: {
      enabled: true,
      muteChildren: false,
      greets: true,
      avatar: { shape: "cat", color: "#f8a01c" },
    },
    runs: [
      makeRun(rHuman, 1, "msg-julio-1", 10),
      makeRun(rFlush, 2, flushId, 24),
      makeRun(rCompact, 3, compactId, 25),
      makeRun(rResume, 4, resumeId, 30),
      makeRun(rFollowup, 5, "msg-wake-followup", 35),
    ],
    items,
  };
}

describe("Nuko Bot system activity visibility", () => {
  it("hides housekeeping messages and their replies by default and shows them clearly marked in developer view", async () => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    const nico = buildSystemActivityFixture();
    const env = installFakeEnvironment([nico], { acceptCommands: true });
    const botChatSub = answerRpc(NUKO_BOT_CHAT_WS_METHODS.subscribe, () =>
      Stream.succeed({
        threadId: nico.id,
        proposals: [],
        saves: [],
        questions: [],
      } satisfies NukoBotChatState),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      botDeveloperView: false,
    });
    await page.viewport(1280, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${nico.id}`] }),
    );
    await router.load();
    const screen = await render(<AppRoot router={router} />, { router: false });

    try {
      await vi.waitFor(
        () => {
          expect(screen.container.textContent).toContain(
            "Check if the nightly release build is green.",
          );
          expect(screen.container.textContent).toContain(
            "All checks passed on main. Ready for the evening batch.",
          );
          expect(screen.container.textContent).toContain(
            "The 4:00 PM ET release batch is ready whenever you want it.",
          );
        },
        { timeout: 10_000 },
      );

      // Default view hides pre-compaction flush, memory noise, FLUSHED, /compact, and auto-resume.
      const defaultText = screen.container.textContent ?? "";
      expect(defaultText).not.toContain("Pre-compaction memory flush");
      expect(defaultText).not.toContain("FLUSHED");
      expect(defaultText).not.toContain("/compact");
      expect(defaultText).not.toContain("Continue where you left off.");
      expect(defaultText).not.toContain("Releases go out in batches every few hours.");
      expect(screen.container.querySelector("[data-nuko-system-activity]")).toBeNull();

      // Turning on Bot developer view surfaces every system item clearly marked.
      await updateClientSettings({ botDeveloperView: true });

      await vi.waitFor(
        () => {
          const text = screen.container.textContent ?? "";
          expect(text).toContain("System activity · Pre-compaction flush");
          expect(text).toContain("System activity · Background reply");
          expect(text).toContain("FLUSHED");
          expect(text).toContain("System activity · Auto-compaction");
          expect(text).toContain("/compact");
          expect(text).toContain("System activity · Auto-resume");
          expect(text).toContain("Continue where you left off.");
        },
        { timeout: 10_000 },
      );

      expect(
        screen.container.querySelector('[data-nuko-system-activity="pre-compact-flush"]'),
      ).not.toBeNull();
      expect(
        screen.container.querySelector('[data-nuko-system-activity="system-reply"]'),
      ).not.toBeNull();
      expect(
        screen.container.querySelector('[data-nuko-system-activity="idle-compact"]'),
      ).not.toBeNull();
      expect(
        screen.container.querySelector('[data-nuko-system-activity="limit-resume"]'),
      ).not.toBeNull();
    } finally {
      await screen[Symbol.asyncDispose]();
      botChatSub[Symbol.dispose]();
      env[Symbol.dispose]();
      style.remove();
    }
  });
});
