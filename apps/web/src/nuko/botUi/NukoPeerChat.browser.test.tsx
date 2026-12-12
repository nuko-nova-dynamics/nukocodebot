import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  MessageId,
  NUKO_BOT_CHAT_WS_METHODS,
  nukoBotGroupKey,
  nukoBotGroupMemberKey,
  type NukoBotChatState,
  type NukoBotGroupMember,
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
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { GLASS_THEME_ID } from "~/nuko/glass/glassTheme";
import { resetNavModeForTests } from "~/nuko/layout/useNavMode";
import { getRouter } from "~/router";
import { applyThemePalette } from "~/themePalette";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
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
  it("replaces the Glass sidebar and chat on a round trip through a draft and Home", async () => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    using _env = installFakeEnvironment([
      ...buildNicoFixture(),
      {
        ...threadWithQuestion("scout", "Publish the update?"),
        title: "Scout",
        botConfig: { enabled: true, muteChildren: false },
        pendingInShell: true,
      },
    ]);
    const draftId = DraftId.make("glass-draft");
    const drafts = useComposerDraftStore.getState();
    drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("glass-draft-thread"),
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      nukoLayout: "conversations",
    });
    resetNavModeForTests();
    applyThemePalette(GLASS_THEME_ID, "dark");
    try {
      await page.viewport(1280, 800);
      const router = getRouter(
        createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/bot-nico`] }),
      );
      await router.load();
      await using screen = await render(<AppRoot router={router} />, { router: false });
      const marker = page.getByRole("button", { name: /Bot chat with Miami Web AI/ });
      const cards = () => screen.container.querySelectorAll("[data-nuko-sidebar-needs-you]");
      await expect.element(marker).toBeVisible();
      await vi.waitFor(() => expect(cards()).toHaveLength(1));

      await router.navigate({ to: "/draft/$draftId", params: { draftId } });
      await expect
        .element(page.getByRole("radio", { name: "Threads" }))
        .toHaveAttribute("aria-checked", "true");
      await expect.element(marker).not.toBeInTheDocument();
      expect(cards()).toHaveLength(0);
      expect(screen.container.querySelectorAll("[data-chat-composer-stack]")).toHaveLength(1);

      await userEvent.click(page.getByRole("radio", { name: /^Bots/ }));
      await expect.element(marker).toBeVisible();
      expect(cards()).toHaveLength(1);
      await userEvent.click(marker);
      await expect.element(page.getByText("Bot-to-Bot channel")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: /^Home,/ }));
      await expect.element(page.getByRole("heading", { name: "Home" })).toBeVisible();
      expect(screen.container.querySelector("[data-nuko-peer-chat-overlay]")).toBeNull();
      expect(screen.container.querySelector("[data-chat-column]")).toBeNull();
      expect(cards()).toHaveLength(0);
    } finally {
      drafts.clearDraftThread(draftId);
      resetNavModeForTests();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      applyThemePalette("system");
      style.remove();
    }
  });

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

  it("renders a named multi-Bot group chat as one compact pill and opens its read-only group transcript", async () => {
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);

    const nicoBase = threadWithHistory("bot-nico-group", 1);
    const jwcBase = threadWithHistory("bot-jwc-group", 1);
    const miamiBase = threadWithHistory("bot-miami-group", 1);
    const at = (minute: number) =>
      DateTime.makeUnsafe(Date.parse(`2026-12-08T18:${String(minute).padStart(2, "0")}:00.000Z`));
    const rHuman = RunId.make("group-run-human");
    const rGroup = RunId.make("group-run-life");
    const members: ReadonlyArray<NukoBotGroupMember> = [
      {
        threadId: nicoBase.id,
        environmentId: ENVIRONMENT_ID,
        name: "Nico",
        avatar: { shape: "cat", color: "#f8a01c" },
      },
      {
        threadId: jwcBase.id,
        environmentId: ENVIRONMENT_ID,
        name: "JWC",
        avatar: { shape: "sprout", color: "#1fbf68" },
      },
      {
        threadId: miamiBase.id,
        environmentId: ENVIRONMENT_ID,
        name: "Miami Web AI",
        avatar: { shape: "rocket", color: "#1f7cf2" },
      },
    ];

    const baseItem = (runId: RunId | null, id: string, ordinal: number, minute: number) => ({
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
        ...baseItem(rHuman, "g-julio-1", 0, 10),
        type: "user_message",
        messageId: MessageId.make("g-msg-julio-1"),
        text: "Coordinate Sunday lunch with JWC and Miami Web AI.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
      },
      {
        ...baseItem(rHuman, "g-nico-1", 1, 11),
        type: "assistant_message",
        messageId: MessageId.make("g-msg-nico-1"),
        text: "I started a Life chat group with both of them.",
        streaming: false,
      },
      {
        ...baseItem(rHuman, "g-out-1", 2, 12),
        type: "dynamic_tool",
        toolName: "mcp__t3-code__t3_bot_group_message",
        title: "Post to Life chat",
        input: {
          group: "Life chat",
          bots: ["JWC", "Miami Web AI"],
          message: "Julio asked about Sunday lunch — does 1pm work?",
        },
        output: {
          nukoChat: {
            kind: "group_message",
            groupId: "life-chat",
            groupName: "Life chat",
            members,
            text: "Julio asked about Sunday lunch — does 1pm work?",
          },
        },
      },
      {
        ...baseItem(rGroup, "g-in-jwc", 3, 14),
        type: "user_message",
        messageId: MessageId.make("g-msg-in-jwc"),
        text: "1pm works for JWC — I can bring cafecito.",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: jwcBase.id,
        nukoBotGroup: {
          groupId: "life-chat",
          groupName: "Life chat",
          sender: members[1]!,
          members,
          hop: 1,
          recentSpeakers: [
            nukoBotGroupMemberKey(nicoBase.id, ENVIRONMENT_ID),
            nukoBotGroupMemberKey(jwcBase.id, ENVIRONMENT_ID),
          ],
        },
        inputIntent: "turn_start",
      },
      {
        ...baseItem(rGroup, "g-wrap-nico", 4, 15),
        type: "assistant_message",
        messageId: MessageId.make("g-msg-wrap-nico"),
        text: "Internal wrap-up that must stay hidden.",
        streaming: false,
      },
      {
        ...baseItem(null, "g-passive-miami", 5, 16),
        type: "notification",
        source: {
          kind: "nuko_bot_group",
          groupId: "life-chat",
          groupName: "Life chat",
          members,
          sender: members[2]!,
        },
        outcome: "completed",
        summary: "1pm works for Miami Web AI too — I will reserve the patio table.",
        detail: "1pm works for Miami Web AI too — I will reserve the patio table.",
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
        {
          ...nicoBase.runs[0]!,
          id: rHuman,
          ordinal: 1,
          userMessageId: MessageId.make("g-msg-julio-1"),
          startedAt: at(10),
          completedAt: at(12),
        },
        {
          ...nicoBase.runs[0]!,
          id: rGroup,
          ordinal: 2,
          userMessageId: MessageId.make("g-msg-in-jwc"),
          startedAt: at(14),
          completedAt: at(15),
        },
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

    const env = installFakeEnvironment([nico, jwc, miami], { acceptCommands: true });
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
          expect(screen.container.textContent).toContain("Coordinate Sunday lunch");
          expect(screen.container.textContent).toContain("I started a Life chat group");
        },
        { timeout: 10_000 },
      );

      // Group transcript and internal wrap-up stay out of main chat.
      const mainText = screen.container.textContent ?? "";
      expect(mainText).not.toContain("1pm works for JWC");
      expect(mainText).not.toContain("reserve the patio table");
      expect(mainText).not.toContain("Internal wrap-up that must stay hidden.");

      // One compact pill renders for the group chat.
      const groupPill = screen.container.querySelector<HTMLButtonElement>(
        `[data-nuko-peer-chat-marker="${nukoBotGroupKey("life-chat")}"] button`,
      );
      expect(groupPill).not.toBeNull();
      expect(groupPill?.textContent).toContain("Life chat");
      expect(groupPill?.textContent).toContain("3");

      // Clicking the pill opens the read-only group transcript with all three Bots.
      await userEvent.click(groupPill!);
      const overlay = await vi.waitFor(() => {
        const node = screen.container.querySelector<HTMLElement>("[data-nuko-peer-chat-overlay]");
        if (node === null) throw new Error("Group chat overlay did not open");
        return node;
      });
      expect(overlay.textContent).toContain("Life chat");
      expect(overlay.textContent).toContain("Bot group · Nico, JWC, Miami Web AI");
      expect(overlay.textContent).toContain("Julio asked about Sunday lunch — does 1pm work?");
      expect(overlay.textContent).toContain("1pm works for JWC — I can bring cafecito.");
      expect(overlay.textContent).toContain(
        "1pm works for Miami Web AI too — I will reserve the patio table.",
      );
      // Single-peer "Open <Peer>" button is hidden for group chats.
      expect(overlay.textContent).not.toContain("Open Life chat");

      // Escape closes the read-only overlay cleanly.
      await userEvent.keyboard("{Escape}");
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
