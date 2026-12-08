import { createMemoryHistory } from "@tanstack/react-router";
import {
  MessageId,
  NUKO_BOT_CHAT_WS_METHODS,
  type NukoBotChatState,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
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

function buildNicoFixture(): ReadonlyArray<FakeThread> {
  const nicoBase = threadWithHistory("bot-nico", 1);
  const jwcBase = threadWithHistory("bot-jwc", 1);
  const miamiBase = threadWithHistory("bot-miami", 1);
  const at = (minute: number) =>
    DateTime.makeUnsafe(Date.parse(`2026-12-08T17:${String(minute).padStart(2, "0")}:00.000Z`));
  const rHuman = RunId.make("nico-run-human");
  const rFromJwc = RunId.make("nico-run-jwc");
  const rFromMiami = RunId.make("nico-run-miami");

  const makeRun = (
    runId: RunId,
    ordinal: number,
    userMessageId: string,
    minute: number,
  ): OrchestrationV2Run => ({
    ...nicoBase.runs[0]!,
    id: runId,
    ordinal,
    userMessageId: MessageId.make(userMessageId),
    startedAt: at(minute),
    completedAt: at(minute + 1),
  });

  const baseItem = (runId: RunId, id: string, ordinal: number, minute: number) => ({
    id: TurnItemId.make(id),
    threadId: nicoBase.id,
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

  const items: OrchestrationV2TurnItem[] = [
    {
      ...baseItem(rHuman, "item-julio-1", 0, 10),
      type: "user_message",
      messageId: MessageId.make("msg-julio-1"),
      text: "Check Joel's email with JWC and let me know if I need to sign off.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rHuman, "item-nico-reply-1", 1, 11),
      type: "assistant_message",
      messageId: MessageId.make("msg-nico-reply-1"),
      text: "On it. I'll coordinate with JWC and Miami Web AI and send you the summary here.",
      streaming: false,
    },
    {
      ...baseItem(rFromJwc, "item-from-jwc", 2, 14),
      type: "user_message",
      messageId: MessageId.make("msg-from-jwc"),
      text: "Hey Nico, Joel asked about moving the live stream archive to the church site.",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: jwcBase.id,
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rFromJwc, "item-handoff-miami", 3, 15),
      type: "dynamic_tool",
      toolName: "mcp__t3-code__t3_bot_message",
      title: "Message Miami Web AI",
      input: {
        bot: "Miami Web AI",
        message: "Can you verify whether the video library switch is ready on the church site?",
      },
      output: {
        threadId: miamiBase.id,
        nukoChat: {
          kind: "handoff",
          threadId: miamiBase.id,
          name: "Miami Web AI",
          text: "Can you verify whether the video library switch is ready on the church site?",
        },
      },
    },
    {
      ...baseItem(rFromJwc, "item-nico-reply-jwc", 4, 16),
      type: "assistant_message",
      messageId: MessageId.make("msg-nico-reply-jwc"),
      text: "Got it, JWC. I asked Miami Web AI to verify the site toggle before we reply to Joel.",
      streaming: false,
    },
    {
      ...baseItem(rFromMiami, "item-from-miami", 5, 18),
      type: "user_message",
      messageId: MessageId.make("msg-from-miami"),
      text: "Miami Web AI's answer to your message:\n\nThe video library is a single toggle and YouTube live playlists are already connected.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: miamiBase.id,
      inputIntent: "turn_start",
    },
    {
      ...baseItem(rFromMiami, "item-send-to-julio", 6, 19),
      type: "dynamic_tool",
      toolName: "mcp__t3-code__send_to_user",
      title: "Send to user",
      input: {
        message:
          "JWC and Miami Web AI confirmed the video library is a single toggle. Ready to draft Joel's reply whenever you give the go-ahead.",
      },
      output: {
        sentMessage:
          "JWC and Miami Web AI confirmed the video library is a single toggle. Ready to draft Joel's reply whenever you give the go-ahead.",
      },
    },
    {
      ...baseItem(rFromMiami, "item-nico-internal-miami", 7, 20),
      type: "assistant_message",
      messageId: MessageId.make("msg-nico-internal-miami"),
      text: "Thanks Miami Web AI, I updated Julio.",
      streaming: false,
    },
  ];

  const nico: FakeThread = {
    ...nicoBase,
    title: "Nico",
    botConfig: {
      enabled: true,
      muteChildren: false,
      greets: true,
      avatar: { shape: "cat", color: "#f8a01c" },
    },
    runs: [
      makeRun(rHuman, 1, "msg-julio-1", 10),
      makeRun(rFromJwc, 2, "msg-from-jwc", 14),
      makeRun(rFromMiami, 3, "msg-from-miami", 18),
    ],
    items,
  };

  const jwc: FakeThread = {
    ...jwcBase,
    title: "JWC",
    botConfig: {
      enabled: true,
      muteChildren: false,
      greets: true,
      avatar: { shape: "sprout", color: "#1fbf68" },
    },
  };

  const miami: FakeThread = {
    ...miamiBase,
    title: "Miami Web AI",
    botConfig: {
      enabled: true,
      muteChildren: false,
      greets: true,
      avatar: { shape: "rocket", color: "#1f7cf2" },
    },
  };

  return [nico, jwc, miami];
}

describe("NukoPeerChat browser flow", () => {
  it("separates Bot-to-Bot exchanges into compact pills and an interactive Bot-to-Bot overlay", async () => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    const threads = buildNicoFixture();
    const nico = threads[0]!;
    const env = installFakeEnvironment(threads, { acceptCommands: true });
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
    });
    await page.viewport(1440, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${nico.id}`] }),
    );
    await router.load();
    const screen = await render(<AppRoot router={router} />, { router: false });

    try {
      await vi.waitFor(
        () => {
          expect(screen.container.textContent).toContain("Check Joel's email with JWC");
          expect(screen.container.textContent).toContain(
            "JWC and Miami Web AI confirmed the video library is a single toggle.",
          );
        },
        { timeout: 10_000 },
      );

      // Bot-to-Bot traffic stays out of Julio's main chat and renders as compact markers.
      const timelineText = screen.container.textContent ?? "";
      expect(timelineText).not.toContain("Hey Nico, Joel asked about moving the live stream");
      expect(timelineText).not.toContain("Got it, JWC. I asked Miami Web AI");
      expect(timelineText).not.toContain("Thanks Miami Web AI, I updated Julio.");

      const jwcMarker = screen.container.querySelector<HTMLButtonElement>(
        `[data-nuko-peer-chat-marker="${ThreadId.make("bot-jwc")}"] button`,
      );
      expect(jwcMarker).not.toBeNull();
      expect(jwcMarker?.textContent).toContain("Bot chat with JWC");

      const headerToggle = screen.container.querySelector<HTMLButtonElement>(
        "[data-nuko-peer-chat-toggle]",
      );
      expect(headerToggle).not.toBeNull();

      // Clicking the marker opens the dedicated Bot-to-Bot conversation overlay.
      await userEvent.click(jwcMarker!);
      const overlay = await vi.waitFor(() => {
        const node = screen.container.querySelector<HTMLElement>("[data-nuko-peer-chat-overlay]");
        if (node === null) throw new Error("Peer chat overlay did not open");
        return node;
      });
      expect(overlay.textContent).toContain("Nico and JWC");
      expect(overlay.textContent).toContain("Hey Nico, Joel asked about moving the live stream");
      expect(overlay.textContent).toContain("Got it, JWC. I asked Miami Web AI");

      // Switch to Miami Web AI inside the Bot-to-Bot overlay.
      const miamiTab = Array.from(overlay.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (button) => button.textContent?.includes("Miami Web AI"),
      );
      expect(miamiTab).not.toBeUndefined();
      await userEvent.click(miamiTab!);
      await vi.waitFor(() => {
        expect(overlay.textContent).toContain("Nico and Miami Web AI");
        expect(overlay.textContent).toContain(
          "The video library is a single toggle and YouTube live playlists are already connected.",
        );
        // The automatic reply wrapper prefix is stripped inside the Bot-to-Bot channel.
        expect(overlay.textContent).not.toContain("Miami Web AI's answer to your message:");
      });

      // Clicking Close chat returns cleanly to Julio's human conversation.
      const closeButton = overlay.querySelector<HTMLButtonElement>("[data-nuko-peer-chat-close]");
      expect(closeButton).not.toBeNull();
      await userEvent.click(closeButton!);
      await vi.waitFor(() => {
        expect(screen.container.querySelector("[data-nuko-peer-chat-overlay]")).toBeNull();
      });
    } finally {
      await screen[Symbol.asyncDispose]();
      botChatSub[Symbol.dispose]();
      env[Symbol.dispose]();
      style.remove();
    }
  });
});
