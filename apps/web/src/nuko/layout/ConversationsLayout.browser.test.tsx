// First: every connection the app opens uses the fake environment's session.
import "../../../test/fakeConnection";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  EnvironmentId,
  NUKO_BOT_CHAT_WS_METHODS,
  type OrchestrationV2TurnItem,
  type ResolvedKeybindingsConfig,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type NukoLayout,
} from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS, isMacPlatform } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { writeBrowserClientSettings } from "~/clientPersistenceStorage";
import "~/components/ChatView";
import { openNewBotDialog } from "~/components/chat/NewBotDialog";
import { SidebarProvider } from "~/components/ui/sidebar";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  isClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { questionAttachmentDraftId } from "~/questionAttachments";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  acceptPendingCommand,
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeEnvironment,
  PROJECT_ID,
  replaceFakeThread,
  threadWithApproval,
  threadWithHistory,
  threadWithQuestion,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { resetDeskDecisionsForTests } from "../desk/deskDecisions";
import { NavModeSwitch } from "./NavModeSwitch";
import { NukoPhoneWorkerStrip } from "./NukoWorkerCards";
import { readNavMode, resetNavModeForTests } from "./useNavMode";

function useStylesheet(): Disposable {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function useLayout(nukoLayout: NukoLayout): Disposable {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    nukoLayout,
  });
  resetNavModeForTests();
  resetDeskDecisionsForTests();
  return {
    [Symbol.dispose]: () => {
      localStorage.clear();
      resetNavModeForTests();
      resetDeskDecisionsForTests();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

const BOT = { enabled: true as const, muteChildren: false };

const botThread = () => {
  const base = threadWithHistory("bot-layout", 1);
  return { ...base, title: "Acme Ops", botConfig: BOT };
};

/** A plain thread, so Threads has one to open. */
const plainThread = () => ({ ...threadWithHistory("plain-layout", 1), title: "Fix the build" });

/** A worker the Bot started, finished. */
const workerThread = () => ({
  ...threadWithHistory("worker-layout", 1),
  title: "Rename the schema fields",
  workerOf: ThreadId.make("bot-layout"),
});

const QUESTION = "Should this fixture prefer strict schemas or UI flexibility?";
const NEXT_QUESTION = "When should this ship?";
const LATER = DateTime.makeUnsafe("2026-03-17T19:20:00.000Z");
const PUSH_REASON = "Pushing runs the hooks this repository configures.";

/** A Bot waiting on a question with two options, as the replay fixture's Question model asks. */
const botAskingThread = (name = "bot-asking"): FakeThread => {
  const base = threadWithQuestion(name, QUESTION);
  return {
    ...base,
    title: "Acme Ops",
    botConfig: BOT,
    pendingInShell: true as const,
    items: base.items.map((item) =>
      item.type === "user_input_request"
        ? {
            ...item,
            questions: item.questions.map((question) => ({
              ...question,
              options: [
                {
                  label: "Strict schemas (Recommended)",
                  value: "strict",
                  description: "Fewer surprises",
                },
                { label: "UI flexibility", value: "flexible", description: "Looser shapes" },
              ],
            })),
          }
        : item,
    ),
  };
};

/**
 * The same Bot with a second question asked later. The shell names the newest request, as the
 * server's does, while the Desk answers the oldest first.
 */
const twoQuestionsBot = (): FakeThread => {
  const base = botAskingThread();
  const first = base.items.find(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "user_input_request" }> =>
      item.type === "user_input_request",
  )!;
  const firstRequest = base.runtimeRequests![0]!;
  const nextId = RuntimeRequestId.make("bot-asking-next");
  return {
    ...base,
    items: [
      ...base.items,
      {
        ...first,
        id: TurnItemId.make("bot-asking-question-next"),
        ordinal: first.ordinal + 1,
        requestId: nextId,
        questions: [
          {
            id: "ship",
            header: "Ship",
            question: NEXT_QUESTION,
            required: true,
            allowCustomAnswer: false,
            options: [
              { label: "Ship today", value: "today", description: "Before the freeze" },
              { label: "Next week", value: "later", description: "After the freeze" },
            ],
          },
        ],
      },
    ],
    runtimeRequests: [{ ...firstRequest, id: nextId, createdAt: LATER }, firstRequest],
  };
};

/** A Bot waiting on its own approval to run a repository's push hooks. */
const botApprovingThread = (): FakeThread => ({
  ...threadWithApproval("bot-approving", {
    requestKind: "command",
    prompt: "git push origin release/1.4",
    reason: PUSH_REASON,
    pushHooks: { branch: "release/1.4", files: [".husky/pre-push"], commands: [] },
  }),
  title: "Acme Ops",
  botConfig: BOT,
});

/** A file staged on a question's answer in its chat, as the chat's attach button stages it. */
function useStagedQuestionFile(threadId: string, requestId: string, questionId: string) {
  const draft = questionAttachmentDraftId(
    ENVIRONMENT_ID,
    ThreadId.make(threadId),
    requestId,
    questionId,
  );
  const file = new File(["report"], "report.pdf", { type: "application/pdf" });
  useComposerDraftStore.getState().addFiles(draft, [
    {
      type: "file",
      id: "staged-report",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    },
  ]);
  return {
    [Symbol.dispose]: () => useComposerDraftStore.getState().removeFile(draft, "staged-report"),
  };
}

/** Client settings saved on this device, read back as a launch reads them. */
function useSavedClientSettings(settings: ClientSettings): Disposable {
  writeBrowserClientSettings(settings);
  __resetClientSettingsPersistenceForTests();
  return {
    [Symbol.dispose]: () => {
      localStorage.clear();
      delete document.documentElement.dataset.nukoLayout;
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

/**
 * The state of each frame that drew the sidebar, read after React commits and before the browser
 * paints: whether the Bots | Threads switch was in it, and the root's layout marker.
 */
function useSidebarFrames() {
  const seen: Array<{ readonly modeSwitch: boolean; readonly marker: string | undefined }> = [];
  const observer = new MutationObserver(() => {
    if (document.querySelector("[data-app-sidebar]") === null) return;
    seen.push({
      modeSwitch: modeSwitch() !== null,
      marker: document.documentElement.dataset.nukoLayout,
    });
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  return { seen, [Symbol.dispose]: () => observer.disconnect() };
}

async function openApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  return { router, screen };
}

const modeSwitch = () => document.querySelector("[data-nuko-mode-switch]");

const segment = (name: RegExp) =>
  page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name });

const openDecision = (bot: string) => page.getByRole("article", { name: `Decision for ${bot}` });

const isMac = isMacPlatform(navigator.platform);
const navKey = (digit: 1 | 2) =>
  isMac ? `{Meta>}${digit}{/Meta}` : `{Control>}${digit}{/Control}`;

describe("Bots-first layout", () => {
  it("leaves Classic stock: no switch, no Bot home from home", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread("classic-asking")], {
      acceptCommands: true,
    });
    using _layout = useLayout("classic");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/");
    await using _screen = screen;

    // Classic keeps its own Needs you section, and nothing counts what needs the user.
    await expect
      .element(page.getByRole("region", { name: "Needs you" }).getByText("Asks you something"))
      .toBeVisible();
    expect(document.querySelector("[data-nuko-count]")).toBeNull();
    expect(modeSwitch()).toBeNull();
    expect(document.documentElement.dataset.nukoLayout).toBeUndefined();
    // A Bot alone does not send Classic to Bot home, and Bot home and the Desk send Classic home.
    expect(router.state.location.pathname).not.toBe("/bots");
    await router.navigate({ to: "/bots" });
    await vi.waitFor(() => expect(router.state.location.pathname).not.toBe("/bots"));
    await router.navigate({ to: "/desk" });
    await vi.waitFor(() => expect(router.state.location.pathname).not.toBe("/desk"));
  });

  it("lands on Bot home with a Bot, and switches Bots | Threads by click and shortcut", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/");
    await using _screen = screen;

    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/bots"));
    await expect
      .element(page.getByRole("heading", { name: "Nothing needs you right now." }))
      .toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Message Acme Ops" })).toBeVisible();
    expect(document.documentElement.dataset.nukoLayout).toBe("conversations");
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");
    const botRow = page.getByRole("button", { name: "Acme Ops" });
    await expect.element(botRow).toBeVisible();

    // Threads opens the newest thread in the classic workspace, with the thread list.
    await userEvent.click(segment(/^Threads/));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("plain-layout"));
    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await expect.element(botRow).not.toBeInTheDocument();

    // Ctrl+1 (⌘1 on a Mac) goes back to where Bots was; Ctrl+2 to the thread Threads was on.
    await userEvent.keyboard(navKey(1));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/bots"));
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard(navKey(2));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("plain-layout"));

    // Take 4's Desk leads to Bot home.
    await router.navigate({ to: "/desk" });
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/bots"));
  });

  it("keeps the count of what needs the user on Bots while Threads shows", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread(), plainThread()], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/plain-layout`);
    await using _screen = screen;

    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await expect.element(segment(/^Bots, 1 need you$/)).toBeVisible();
    expect(router.state.location.pathname).toContain("plain-layout");
  });

  it("returns to the Bot chat from the back pill after the switch", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");
    await userEvent.click(segment(/^Threads/));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("plain-layout"));
    const pill = page.getByRole("button", { name: "Back to Acme Ops" });
    await expect.element(pill).toBeVisible();
    await userEvent.click(pill);
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/bot-layout`),
    );
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("button", { name: "Back to Acme Ops" }))
      .not.toBeInTheDocument();
  });

  it("puts a Bot's workers first in its panel, and opens one in Threads", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), workerThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1440, 900);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    const workers = page.getByRole("region", { name: "Workers" });
    await expect.element(workers).toBeVisible();
    // Its tabs sit behind the profile.
    await expect.element(page.getByRole("tab", { name: "Activity" })).not.toBeInTheDocument();
    await userEvent.click(workers.getByRole("button", { name: /Ended/ }));
    await userEvent.click(page.getByRole("button", { name: /Rename the schema fields, Done/ }));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("worker-layout"));
    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await userEvent.click(page.getByRole("button", { name: "Back to Acme Ops" }));
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/bot-layout`),
    );

    // The profile holds every tab, and leads back to the workers.
    await userEvent.click(page.getByRole("button", { name: "Open Acme Ops's profile" }));
    await expect.element(page.getByRole("tab", { name: "Activity" })).toBeVisible();
    await expect.element(page.getByRole("tab", { name: "Settings" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Workers", exact: true }));
    await expect.element(page.getByRole("region", { name: "Workers" })).toBeVisible();
  });

  it("opens another Bot's question from its sidebar row and answers it there", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread(), botThread()], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    const sidebarCards = page.getByRole("region", { name: "Needs you" });
    const row = sidebarCards.getByRole("button", { name: /Acme Ops/ });
    await expect.element(row).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(sidebarCards.getByRole("button", { name: /Strict schemas/ }))
      .not.toBeInTheDocument();
    await userEvent.click(row);
    await expect.element(sidebarCards.getByText(QUESTION)).toBeVisible();
    await userEvent.click(sidebarCards.getByRole("button", { name: /Strict schemas/ }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
      ).toMatchObject({
        threadId: "bot-asking",
        requestId: "bot-asking-request",
        answers: { choice: "strict" },
      }),
    );
    await expect
      .element(sidebarCards.getByText("Answered: Strict schemas (Recommended)"))
      .toBeVisible();
  });

  it("answers a Bot's question on Bot home, through the chat's own call", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    // The open decision shows the question itself and its options, not "Asks you something".
    const decision = openDecision("Acme Ops");
    await expect.element(decision.getByText(QUESTION)).toBeVisible();
    await expect.element(decision.getByText("Fewer surprises")).toBeVisible();
    // One list, shared: the question counts once on Home and here. The switch repeats no count
    // while Bots shows.
    await expect.element(page.getByRole("button", { name: "Home, 1 need you" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "One thing needs you." })).toBeVisible();
    await expect.element(segment(/^Bots$/)).toBeVisible();
    // Bot home lists the decisions itself; the sidebar does not repeat them.
    expect(document.querySelector("[data-nuko-sidebar-needs-you]")).toBeNull();

    (decision.element() as HTMLElement).focus();
    await userEvent.keyboard("b");
    await expect.element(decision.getByRole("button", { name: /UI flexibility/ })).toHaveFocus();
    await userEvent.keyboard("a");
    await expect.element(decision.getByRole("button", { name: /Strict schemas/ })).toHaveFocus();
    expect(dispatchedCommands().some((command) => command.type === "runtime-request.respond")).toBe(
      false,
    );
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
      ).toMatchObject({
        threadId: "bot-asking",
        requestId: "bot-asking-request",
        answers: { choice: "strict" },
      }),
    );
    // One line says what was answered, and nothing is left to answer twice.
    await expect.element(page.getByText("Answered: Strict schemas (Recommended)")).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Nothing needs you right now." }))
      .toBeVisible();
    await expect.element(decision).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /UI flexibility/ }))
      .not.toBeInTheDocument();
  });

  it("sends a message to the chief from Bot home and opens its chat", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    const field = page.getByRole("textbox", { name: "Message Acme Ops" });
    await userEvent.fill(field, "Check the nightly build");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "message.dispatch"),
      ).toMatchObject({ threadId: "bot-layout" }),
    );
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/bot-layout`),
    );
  });

  it("shows the phone tab bar: Bots with its count, Threads and More", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread(), plainThread()], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(390, 844);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    const tabBar = page.getByRole("navigation", { name: "Main" });
    const bots = tabBar.getByRole("button", { name: "Bots, 1 need you" });
    await expect.element(bots).toHaveAttribute("aria-current", "page");
    expect(modeSwitch()).toBeNull();
    // Bots is the contact list on a phone, under what needs the user.
    await expect
      .element(page.getByRole("region", { name: "Bots" }).getByText("Acme Ops"))
      .toBeVisible();
    await userEvent.click(tabBar.getByRole("button", { name: "More" }));
    const more = page.getByRole("dialog", { name: "More" });
    await expect.element(more.getByRole("button", { name: "Settings" })).toBeVisible();
    await expect.element(more.getByRole("button", { name: "Usage" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(
      page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Threads" }),
    );
    await expect.element(page.getByText("Fix the build")).toBeVisible();
    expect(router.state.location.pathname).toBe("/bots");
  });

  it("returns a phone to Bots mode from the Threads list's Bots tab", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread(), plainThread()], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(390, 844);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    await userEvent.click(
      page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Threads" }),
    );
    await expect.element(page.getByText("Fix the build")).toBeVisible();
    expect(readNavMode().mode).toBe("threads");
    // Bot home is still the page under the list, so the route does not change.
    await userEvent.click(
      page
        .getByRole("navigation", { name: "Main" })
        .getByRole("button", { name: "Bots, 1 need you" }),
    );
    await expect.element(page.getByText("Fix the build")).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/bots");
    expect(readNavMode().mode).toBe("bots");
  });

  it("moves a card on to the next question once the first is answered", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([twoQuestionsBot()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    // The oldest request shows first, though the shell names the newest.
    await expect.element(page.getByText(QUESTION)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /Strict schemas/ }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
      ).toMatchObject({ requestId: "bot-asking-request", answers: { choice: "strict" } }),
    );
    await expect.element(page.getByText("Answered: Strict schemas (Recommended)")).toBeVisible();

    // The server resolves the first request; the second still waits.
    const [newer, older] = twoQuestionsBot().runtimeRequests!;
    replaceFakeThread({
      ...twoQuestionsBot(),
      runtimeRequests: [newer!, { ...older!, status: "resolved", resolvedAt: LATER }],
    });

    // The next question gets its own card, live, beside the confirmation.
    const ship = page.getByRole("button", { name: /Ship today/ });
    await expect.element(page.getByText(NEXT_QUESTION)).toBeVisible();
    await expect.element(ship).toBeEnabled();
    expect(ship.element().closest("[inert]")).toBeNull();
    await expect.element(page.getByText("Answered: Strict schemas (Recommended)")).toBeVisible();
    await userEvent.click(ship);
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
      ).toMatchObject([
        { requestId: "bot-asking-request" },
        { requestId: "bot-asking-next", answers: { ship: "today" } },
      ]),
    );
  });

  it("sends an answer with a file attached in the chat from the chat, not Bot home", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    using _file = useStagedQuestionFile("bot-asking", "bot-asking-request", "choice");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    await expect.element(page.getByText(QUESTION)).toBeVisible();
    await expect
      .element(page.getByText("This answer has an attachment in its chat. Send it from there."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: /Strict schemas/ })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Answer in chat" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-asking"));
    expect(dispatchedCommands().some((command) => command.type === "runtime-request.respond")).toBe(
      false,
    );
  });

  it("shows an approval's push hooks and reason before it can be approved", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botApprovingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    const card = openDecision("Acme Ops");
    await expect.element(card.getByText("Run this repository's push hooks?")).toBeVisible();
    await expect.element(card.getByText("release/1.4")).toBeVisible();
    await expect.element(card.getByText(".husky/pre-push")).toBeVisible();
    await expect.element(card.getByText(PUSH_REASON)).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Approve" }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
      ).toMatchObject({ requestId: "bot-approving-request", decision: "accept" }),
    );
  });

  it("opens only the chats of Bots that need the user", async () => {
    using _style = useStylesheet();
    // Fresh Bots, so no chat an earlier test opened is still held.
    const asking = { ...botAskingThread("desk-asking"), title: "Asking" };
    const idle = { ...threadWithHistory("desk-idle", 1), title: "Idle", botConfig: BOT };
    using _env = installFakeEnvironment([asking, idle], { acceptCommands: true });
    using _layout = useLayout("conversations");
    const opened: Array<string> = [];
    const record = (input: { readonly threadId: string }) => {
      opened.push(input.threadId);
      return Stream.never;
    };
    using _chat = answerRpc(NUKO_BOT_CHAT_WS_METHODS.subscribe, record);
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    await expect.element(page.getByText(QUESTION)).toBeVisible();
    await vi.waitFor(() => expect(opened).toContain("desk-asking"));
    expect(opened).not.toContain("desk-idle");
  });

  it("draws a neutral focus ring on its own controls in the stock theme", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    await expect.element(page.getByText(QUESTION)).toBeVisible();
    const ringOf = (element: Element) =>
      getComputedStyle(element).getPropertyValue("--contrast-ring");
    const switchSegment = document.querySelector('[data-nav-mode="bots"]')!;
    const option = page.getByRole("button", { name: /Strict schemas/ }).element();
    expect(ringOf(switchSegment)).toBe(
      getComputedStyle(switchSegment).getPropertyValue("--sidebar-foreground"),
    );
    expect(ringOf(option)).toBe(getComputedStyle(option).getPropertyValue("--foreground"));
    // The stock ring itself is untouched outside the layout's controls.
    expect(ringOf(document.documentElement)).not.toBe(ringOf(option));
  });

  it("keeps Bots first across a reload, with no Classic frame first", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread()], { acceptCommands: true });
    using _saved = useSavedClientSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    resetNavModeForTests();
    await page.viewport(1280, 760);

    // First visit: Classic, then Bots first chosen as Settings saves it.
    {
      const { screen } = await openApp("/");
      await using _screen = screen;
      await vi.waitFor(() => expect(isClientSettingsHydrated()).toBe(true));
      await expect.element(page.getByRole("button", { name: "Acme Ops" })).toBeVisible();
      expect(modeSwitch()).toBeNull();
      await updateClientSettings({ nukoLayout: "conversations" });
      await vi.waitFor(() => expect(modeSwitch()).not.toBeNull());
    }

    // Reload: a new document, and settings not loaded yet.
    delete document.documentElement.dataset.nukoLayout;
    __resetClientSettingsPersistenceForTests();
    resetNavModeForTests();
    using frames = useSidebarFrames();
    const { router, screen } = await openApp("/");
    await using _screen = screen;
    await vi.waitFor(() => expect(isClientSettingsHydrated()).toBe(true));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/bots"));
    expect(modeSwitch()).not.toBeNull();
    // Every frame that drew the sidebar drew it with the switch, under the layout's root marker.
    expect(frames.seen.length).toBeGreaterThan(0);
    expect(
      frames.seen.filter((frame) => !frame.modeSwitch || frame.marker !== "conversations"),
    ).toEqual([]);
  });

  it("keeps a Home draft for the Bot it was written to when another Bot becomes the addressee", async () => {
    using _style = useStylesheet();
    // No chief yet: Home addresses the first Bot until the chief's machine reports in.
    const standIn = { ...threadWithHistory("bot-stand-in", 1), title: "Pixel", botConfig: BOT };
    const later = { ...threadWithHistory("bot-chief", 1), title: "Nico", botConfig: BOT };
    using _env = installFakeEnvironment([standIn, later], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    await userEvent.fill(page.getByRole("textbox", { name: "Message Pixel" }), "Check the build");
    replaceFakeThread({ ...later, botConfig: { ...BOT, chief: true } });
    const field = page.getByRole("textbox", { name: "Message Nico" });
    await expect.element(field).toHaveValue("Check the build");
    await expect.element(page.getByText("This now goes to Nico, not Pixel.")).toBeVisible();
    // Enter does not send it on to the new addressee.
    await userEvent.click(field);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);

    await userEvent.click(page.getByRole("button", { name: "Send to Nico" }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "message.dispatch"),
      ).toMatchObject([{ threadId: "bot-chief" }]),
    );
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/bot-chief`),
    );
  });

  it("leaves the user on the page they opened while a Home message was on its way", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], {
      acceptCommands: true,
      holdCommand: (command) => command.type === "message.dispatch",
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    const field = page.getByRole("textbox", { name: "Message Acme Ops" });
    await userEvent.fill(field, "Ship it");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(
        true,
      ),
    );
    // The user moves on while it is on its way (here to another entry of the same page, so the
    // composer stays to show when the send landed).
    await router.navigate({ to: "/bots", hash: "later" });
    await acceptPendingCommand();
    await expect.element(field).toHaveValue("");
    // The send's own navigation would have pushed by now; the user's entry stays.
    expect(router.history.location.pathname).toBe("/bots");
    expect(router.history.location.hash).toBe("#later");
  });

  it("keeps Bot home and the text typed while a Home message was on its way", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], {
      acceptCommands: true,
      holdCommand: (command) => command.type === "message.dispatch",
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    const field = page.getByRole("textbox", { name: "Message Acme Ops" });
    await userEvent.fill(field, "Ship it");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(
        true,
      ),
    );
    await userEvent.type(field, " and tag it");
    await acceptPendingCommand();
    await expect.element(field).toHaveValue("Ship it and tag it");
    expect(router.state.location.pathname).toBe("/bots");
  });

  it("leaves ⌘1 and ⌘2 to an open dialog and to a field that takes the key", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");

    // A field of its own that picks with ⌘2 (Ctrl+2 off a Mac), as the SSH host suggestions pick
    // with ⌘N.
    const field = document.createElement("input");
    field.setAttribute("aria-label", "Pick a host");
    const picked: Array<string> = [];
    field.addEventListener("keydown", (event) => {
      if ((isMac ? event.metaKey : event.ctrlKey) && event.key === "2") {
        event.preventDefault();
        picked.push("second");
      }
    });
    document.body.append(field);
    try {
      field.focus();
      await userEvent.keyboard(navKey(2));
      expect(picked).toEqual(["second"]);
    } finally {
      field.remove();
    }
    // A switch navigates as the key is handled, so the history would hold it already.
    expect(router.history.location.pathname).toBe("/bots");
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");

    // A dialog keeps the keys while it is open.
    openNewBotDialog(ENVIRONMENT_ID);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard(navKey(2));
    expect(router.history.location.pathname).toBe("/bots");
    // The rest of the page is hidden from the dialog's accessibility tree, so read the switch.
    expect(document.querySelector('[data-nav-mode="bots"]')?.getAttribute("aria-checked")).toBe(
      "true",
    );
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("keeps the thread list from jumping on ⌘1 and ⌘2 behind a dialog in Threads", async () => {
    using _style = useStylesheet();
    const second = { ...threadWithHistory("plain-second", 1), title: "Write the docs" };
    // The list's jumps are the desktop app's; here they are bound in the browser too.
    const jumpsAnywhere: ResolvedKeybindingsConfig = DEFAULT_RESOLVED_KEYBINDINGS.map((rule) => {
      if (!rule.command.startsWith("thread.jump.")) return rule;
      const { whenAst: _desktopOnly, ...anywhere } = rule;
      return anywhere;
    });
    using _env = installFakeEnvironment([botThread(), plainThread(), second], {
      acceptCommands: true,
      keybindings: jumpsAnywhere,
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/plain-layout`);
    await using _screen = screen;
    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");

    openNewBotDialog(ENVIRONMENT_ID);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    // One of the two keys would jump to the other thread in Classic's list.
    await userEvent.keyboard(navKey(1));
    await userEvent.keyboard(navKey(2));
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/plain-layout`);
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("leaves ⌘1 to a dialog that focus has not reached yet", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/plain-layout`);
    await using _screen = screen;
    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");

    openNewBotDialog(ENVIRONMENT_ID);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    const key = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "1",
      code: "Digit1",
      metaKey: isMac,
      ctrlKey: !isMac,
    });
    const leftAlone = document.body.dispatchEvent(key);
    const pathname = router.history.location.pathname;
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    expect(leftAlone).toBe(true);
    expect(pathname).toBe(`/${ENVIRONMENT_ID}/plain-layout`);
  });

  it("says a different Bot with the same name now gets a Home draft", async () => {
    using _style = useStylesheet();
    const standIn = { ...threadWithHistory("bot-stand-in", 1), title: "New Bot", botConfig: BOT };
    const later = { ...threadWithHistory("bot-chief", 1), title: "New Bot", botConfig: BOT };
    using _env = installFakeEnvironment([standIn, later], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    await userEvent.fill(page.getByRole("textbox", { name: "Message New Bot" }), "Check the build");
    replaceFakeThread({ ...later, botConfig: { ...BOT, chief: true } });
    await expect
      .element(page.getByText("A different Bot named New Bot now gets this."))
      .toBeVisible();
    await expect
      .element(page.getByText("This now goes to New Bot, not New Bot."))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Send to New Bot" }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "message.dispatch"),
      ).toMatchObject([{ threadId: "bot-chief" }]),
    );
  });

  it("returns Threads to a thread whose id the router encodes, not the newest one", async () => {
    using _style = useStylesheet();
    const imported = { ...threadWithHistory("imported:abc", 1), title: "Imported notes" };
    const newer = {
      ...plainThread(),
      updatedAt: DateTime.makeUnsafe("2026-03-18T10:00:00.000Z"),
    };
    using _env = installFakeEnvironment([botThread(), imported, newer], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/imported%3Aabc`);
    await using _screen = screen;

    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await userEvent.click(segment(/^Bots/));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/bots"));
    await userEvent.click(segment(/^Threads/));
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/imported%3Aabc`),
    );
  });

  it("drops a discarded draft from Threads and opens the newest thread instead", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    const draftId = DraftId.make("draft-discarded");
    const drafts = useComposerDraftStore.getState();
    drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("draft-discarded-thread"),
    });
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/draft/${draftId}`);
    await using _screen = screen;

    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await userEvent.click(segment(/^Bots/));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/bots"));
    useComposerDraftStore.getState().clearDraftThread(draftId);
    await userEvent.click(segment(/^Threads/));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("plain-layout"));
  });

  it("names the card's own Bot on the back pill, and shows none on a thread opened directly", async () => {
    using _style = useStylesheet();
    const scout = { ...threadWithHistory("bot-scout", 1), title: "Scout", botConfig: BOT };
    const asking = {
      ...threadWithQuestion("worker-asking", QUESTION),
      title: "Pick the schema style",
      workerOf: ThreadId.make("bot-scout"),
      pendingInShell: true as const,
    };
    using _env = installFakeEnvironment([botThread(), scout, asking, plainThread()], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    {
      // In Acme Ops's chat, a card for Scout's worker opens the worker; the pill leads to Scout.
      const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
      await using _screen = screen;
      const card = page.getByRole("region", { name: "Needs you" });
      await userEvent.click(card.getByRole("button", { name: /Scout/ }));
      await expect.element(card.getByText(QUESTION)).toBeVisible();
      await userEvent.click(card.getByRole("button", { name: "Details" }));
      await userEvent.click(card.getByRole("button", { name: "Open thread" }));
      await vi.waitFor(() => expect(router.state.location.pathname).toContain("worker-asking"));
      await expect.element(page.getByRole("button", { name: "Back to Scout" })).toBeVisible();
      expect(document.querySelectorAll("[data-nuko-back-pill]")).toHaveLength(1);
    }

    // A new window opened straight on a thread has no way back to a Bot.
    resetNavModeForTests();
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/plain-layout`);
    await using _screen = screen;
    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByText("Fix the build").first()).toBeVisible();
    expect(router.state.location.pathname).toContain("plain-layout");
    expect(document.querySelector("[data-nuko-back-pill]")).toBeNull();
  });

  it("shows the back pill on a thread read through another machine", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    await router.navigate({
      to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      params: {
        viaEnvironmentId: ENVIRONMENT_ID,
        linkedEnvironmentId: EnvironmentId.make("environment-elsewhere"),
        linkedThreadId: ThreadId.make("worker-elsewhere"),
      },
      state: {
        nukoReturnTo: { kind: "thread", environmentId: ENVIRONMENT_ID, threadId: "bot-layout" },
      },
    });
    const pill = page.getByRole("button", { name: "Back to Acme Ops" });
    await expect.element(pill).toBeVisible();
    await userEvent.click(pill);
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/bot-layout`),
    );
  });

  it("closes a phone's list when a Needs you card opens a chat", async () => {
    using _style = useStylesheet();
    const asking = { ...botAskingThread("phone-asking"), title: "Scout" };
    using _env = installFakeEnvironment([botThread(), asking], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(390, 844);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    await userEvent.click(page.getByRole("button", { name: "Toggle main sidebar" }));
    const cards = page.getByRole("region", { name: "Needs you" });
    await userEvent.click(cards.getByRole("button", { name: /Scout/ }));
    await expect.element(cards.getByText(QUESTION)).toBeVisible();
    await userEvent.click(cards.getByRole("button", { name: "Details" }));
    await userEvent.click(cards.getByRole("button", { name: "Open chat" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("phone-asking"));
    // The sheet stays mounted while closed; it is no longer open.
    const sheet = document.querySelector('[data-mobile="true"][data-sidebar="sidebar"]');
    await vi.waitFor(() => expect(sheet?.hasAttribute("data-open")).toBe(false));
  });

  it("keeps a Bot's message out of Needs you and its count, and marks the Bot unread", async () => {
    using _style = useStylesheet();
    const news = {
      ...threadWithHistory("bot-news", 1),
      title: "Remi",
      botConfig: {
        ...BOT,
        messagedAt: "2026-03-17T19:30:00.000Z",
        messagePreview: "Two npm emails came in.",
      },
    };
    const asking = { ...botAskingThread("news-asking"), title: "Scout" };
    using _env = installFakeEnvironment([botThread(), news, asking], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/bots");
    await using _screen = screen;

    // Scout's question is the one decision on Home; Remi's message is not a second.
    await expect.element(page.getByRole("heading", { name: "One thing needs you." })).toBeVisible();
    await expect.element(openDecision("Scout")).toBeVisible();
    const waiting = page.getByRole("list", { name: "Waiting" });
    await expect.element(waiting.getByRole("button", { name: /Scout/ })).toBeVisible();
    expect(waiting.getByRole("listitem").elements()).toHaveLength(1);
    await expect.element(page.getByRole("button", { name: "Home, 1 need you" })).toBeVisible();
    const unreadRemi = page
      .getByRole("region", { name: "Bots" })
      .getByRole("button", { name: /New message.*Remi/ });
    await expect.element(unreadRemi.getByText("Two npm emails came in.")).toBeVisible();

    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: "bot-layout" },
    });
    const needsYou = page.getByRole("region", { name: "Needs you" });
    await expect.element(needsYou.getByRole("button", { name: /Scout/ })).toBeVisible();
    expect(needsYou.getByRole("listitem").elements()).toHaveLength(1);
    await expect.element(unreadRemi).toBeVisible();
  });

  it("keeps an answer on its way busy everywhere, so Bot home cannot send it again", async () => {
    using _style = useStylesheet();
    const asking = { ...botAskingThread("twice-asking"), title: "Scout" };
    using _env = installFakeEnvironment([botThread(), asking], {
      acceptCommands: true,
      holdCommand: (command) => command.type === "runtime-request.respond",
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    const sidebarCards = page.getByRole("region", { name: "Needs you" });
    await userEvent.click(sidebarCards.getByRole("button", { name: /Scout/ }));
    await userEvent.click(sidebarCards.getByRole("button", { name: /Strict schemas/ }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
      ).toHaveLength(1),
    );
    // Home before the server's update: the same decision, busy.
    await router.navigate({ to: "/bots" });
    const decision = openDecision("Scout");
    await expect.element(decision.getByRole("button", { name: /Strict schemas/ })).toBeDisabled();
    await expect.element(decision.getByRole("button", { name: /UI flexibility/ })).toBeDisabled();
    await acceptPendingCommand();
    // Once it lands, Home says so and offers it no more.
    await expect.element(page.getByText("Answered: Strict schemas (Recommended)")).toBeVisible();
    await expect.element(decision).not.toBeInTheDocument();
    expect(
      dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
    ).toHaveLength(1);
  });

  it("shows on each worker card the tools its Bot handed it", async () => {
    using _style = useStylesheet();
    // Fresh threads, so no ask an earlier test left unanswered is still held.
    const bot = { ...threadWithHistory("bot-tools", 1), title: "Acme Ops", botConfig: BOT };
    const worker = {
      ...threadWithHistory("worker-tools", 1),
      title: "Rename the schema fields",
      workerOf: ThreadId.make("bot-tools"),
    };
    using _env = installFakeEnvironment([bot, worker], { acceptCommands: true });
    using _layout = useLayout("conversations");
    using _tools = answerRpc(
      NUKO_BOT_CHAT_WS_METHODS.workerTools,
      (input: { readonly workerThreadIds: ReadonlyArray<string> }) =>
        Effect.succeed({
          workers: input.workerThreadIds.map((threadId) => ({
            threadId,
            names: ["github", "linear"],
          })),
        }),
    );
    await page.viewport(1440, 900);
    const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-tools`);
    await using _screen = screen;

    const workers = page.getByRole("region", { name: "Workers" });
    await userEvent.click(workers.getByRole("button", { name: /Ended/ }));
    await expect
      .element(
        page
          .getByRole("button", { name: /Rename the schema fields, Done/ })
          .getByText("Tools: github, linear"),
      )
      .toBeVisible();
  });

  it("mounts nothing that reads the threads for the switch or the worker strip in Classic", async () => {
    using _env = installFakeEnvironment([botThread(), workerThread()], { acceptCommands: true });
    using _layout = useLayout("classic");
    await page.viewport(390, 844);
    const listeners = () =>
      appAtomRegistry.getNodes().get(environmentThreadShells.quietThreadShellsAtom)?.listeners
        .size ?? 0;
    const before = listeners();
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <NavModeSwitch />
          <NukoPhoneWorkerStrip
            threadRef={scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("bot-layout"))}
          />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    expect(listeners()).toBe(before);
  });

  it("keeps home off Bot home without a Bot", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([threadWithHistory("plain-thread", 1)], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/");
    await using _screen = screen;

    await vi.waitFor(() => expect(modeSwitch()).not.toBeNull());
    // Without a Bot, home starts a draft as Classic does; it never picks Bot home.
    await vi.waitFor(() => expect(router.state.location.pathname).not.toBe("/"), {
      timeout: 6000,
    });
    expect(router.state.location.pathname).not.toBe("/bots");
  });
});
