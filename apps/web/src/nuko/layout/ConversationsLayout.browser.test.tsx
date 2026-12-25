// First: every connection the app opens uses the fake environment's session.
import "../../../test/fakeConnection";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createMemoryHistory } from "@tanstack/react-router";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { NUKO_BOT_CHAT_WS_METHODS } from "@t3tools/contracts/nuko/botChat";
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
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeEnvironment,
  replaceFakeThread,
  PROJECT_ID,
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

const speaking = () => [...document.querySelectorAll("[data-nuko-speaking]")];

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

    // In Classic too, a Bot that waits says so on its own row, and no count or section does.
    await expect.element(page.getByRole("button", { name: /Needs you/ })).toBeVisible();
    expect(page.getByRole("region", { name: "Needs you" }).query()).toBeNull();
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

  it("opens the chief's chat with a Bot, and switches Bots | Threads by click and shortcut", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botThread(), plainThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp("/");
    await using _screen = screen;

    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-layout"));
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
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-layout"));
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard(navKey(2));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("plain-layout"));

    // Take 4's Desk leads to the chief's chat.
    await router.navigate({ to: "/desk" });
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-layout"));
  });

  it("shows who is asking on Bots while Threads shows", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botAskingThread(), plainThread()], {
      acceptCommands: true,
    });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/plain-layout`);
    await using _screen = screen;

    await expect.element(segment(/^Threads/)).toHaveAttribute("aria-checked", "true");
    await expect.element(segment(/^Bots\. Asking: /)).toBeVisible();
    expect(router.state.location.pathname).toContain("plain-layout");
  });

  it("keeps a waiting Bot's face at the edge of the list only while its row is out of sight", async () => {
    using _style = useStylesheet();
    const resting = Array.from({ length: 14 }, (_, index) => ({
      ...threadWithHistory(`resting-${index}`, 1),
      title: `Resting ${index}`,
      botConfig: BOT,
    }));
    using _env = installFakeEnvironment([...resting, botAskingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 560);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/resting-0`);
    await using _screen = screen;

    const rowOf = (name: string) =>
      document.querySelector<HTMLElement>(`[data-nuko-bot-key$="${name}"]`)!;
    await vi.waitFor(() => expect(rowOf("bot-asking")).not.toBeNull());
    const face = page.getByRole("button", { name: /^Acme Ops asks: / });

    rowOf("bot-asking").scrollIntoView({ block: "center" });
    await expect.element(face).not.toBeInTheDocument();

    const others = [...document.querySelectorAll<HTMLElement>("[data-nuko-bot-key]")];
    const far =
      others.indexOf(rowOf("bot-asking")) < others.length / 2 ? others.at(-1)! : others[0]!;
    far.scrollIntoView({ block: "center" });
    await expect.element(face).toBeVisible();

    await userEvent.click(face);
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-asking"));
    await expect.element(face).not.toBeInTheDocument();
  });

  it("keeps the faces at a phone list's edges clear of the page header and the tab bar", async () => {
    using _style = useStylesheet();
    const resting = Array.from({ length: 16 }, (_, index) => ({
      ...threadWithHistory(`resting-${index}`, 1),
      title: `Resting ${index}`,
      botConfig: BOT,
    }));
    using _env = installFakeEnvironment([...resting, botAskingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(390, 600);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    const asking = () => document.querySelector<HTMLElement>('[data-nuko-bot-key$="bot-asking"]')!;
    await vi.waitFor(() => expect(asking()).not.toBeNull());
    const scroller = asking().closest<HTMLElement>(".overflow-y-auto")!;
    const face = page.getByRole("button", { name: /^Acme Ops asks: / });
    const facing = async (top: number) => {
      scroller.scrollTop = top;
      await expect.element(face).toBeVisible();
      const box = face.element().getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      expect(face.element().contains(hit)).toBe(true);
      return box;
    };
    const middle = asking().offsetTop > scroller.scrollHeight / 2;
    const box = await facing(middle ? 0 : scroller.scrollHeight);
    const tabBar = document.querySelector("[data-nuko-tabbar]")!.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(tabBar.top);
    expect(box.top).toBeGreaterThanOrEqual(scroller.getBoundingClientRect().top);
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

  it("opens Bots on the chief's chat, and says which approval question a message was sent under", async () => {
    using _style = useStylesheet();
    const seen = {
      requestId: RuntimeRequestId.make("release"),
      askedAt: "2026-12-24T10:00:00.000Z",
    };
    const bot = botThread();
    using _env = installFakeEnvironment(
      [
        {
          ...bot,
          botConfig: {
            ...BOT,
            approvalQuestions: [
              { ...seen, threadId: ThreadId.make("worker-layout"), question: "Release it?" },
            ],
          },
        },
      ],
      { acceptCommands: true },
    );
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
      ).toMatchObject({ threadId: "bot-layout", nukoSeenApproval: seen }),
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
    const bots = tabBar.getByRole("button", { name: /^Bots\. Asking: / });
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
        .getByRole("button", { name: /^Bots\. Asking: / }),
    );
    await expect.element(page.getByText("Fix the build")).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/bots");
    expect(readNavMode().mode).toBe("bots");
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

    await expect.element(page.getByText(QUESTION).first()).toBeVisible();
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

    await expect.element(page.getByText(QUESTION).first()).toBeVisible();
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
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-layout"));
    expect(modeSwitch()).not.toBeNull();
    // Every frame that drew the sidebar drew it with the switch, under the layout's root marker.
    expect(frames.seen.length).toBeGreaterThan(0);
    expect(
      frames.seen.filter((frame) => !frame.modeSwitch || frame.marker !== "conversations"),
    ).toEqual([]);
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
    expect(router.history.location.pathname).toContain("bot-layout");
    await expect.element(segment(/^Bots/)).toHaveAttribute("aria-checked", "true");

    // A dialog keeps the keys while it is open.
    openNewBotDialog(ENVIRONMENT_ID);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard(navKey(2));
    expect(router.history.location.pathname).toContain("bot-layout");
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
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-layout"));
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
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-layout"));
    useComposerDraftStore.getState().clearDraftThread(draftId);
    await userEvent.click(segment(/^Threads/));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("plain-layout"));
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

  it("lets a Bot that needs the user ask in its row, and opens its chat on the question", async () => {
    using _style = useStylesheet();
    const asking = { ...botAskingThread(), title: "Scout" };
    using _env = installFakeEnvironment([botThread(), asking], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    const row = page.getByRole("button", { name: /^Scout/ });
    await expect.element(row.getByText(QUESTION)).toBeVisible();
    expect(speaking()).toHaveLength(1);
    const rows = [...document.querySelectorAll<HTMLElement>("[data-nuko-bot-key]")];
    expect(rows.map((bot) => bot.dataset.nukoBotKey?.split(":").at(-1))).toEqual([
      "bot-layout",
      "bot-asking",
    ]);
    expect(new Set(rows.map((bot) => bot.offsetHeight)).size).toBe(1);
    await userEvent.click(row);
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("bot-asking"));
    await expect.element(page.getByText(QUESTION).first()).toBeVisible();
    await expect.element(page.getByText("Fewer surprises")).toBeVisible();
  });

  it("offers the next Bot that waits in the chat, by key and by click, and answers nothing itself", async () => {
    using _style = useStylesheet();
    const scout = { ...botAskingThread("round-scout"), title: "Scout" };
    const remi = { ...botAskingThread("round-remi"), title: "Remi" };
    using _env = installFakeEnvironment([scout, remi], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 900);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/round-scout`);
    await using _screen = screen;

    await expect.element(page.getByRole("button", { name: /Later, open Remi/ })).toBeVisible();
    const chord = "{ControlOrMeta>}{Enter}{/ControlOrMeta}";
    const elsewhere = document.createElement("div");
    elsewhere.innerHTML = `<div data-side-chat-pane><div data-chat-column><div data-chat-composer-stack>
      <div contenteditable="true">For the worker</div></div></div></div><button>In a dialog</button>
      <div data-nuko-bot-key="renamed"><input value="Scout" /></div>`;
    document.body.append(elsewhere);
    const takesTheKey = (target: Element) =>
      !target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          [isMac ? "metaKey" : "ctrlKey"]: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    for (const target of elsewhere.querySelectorAll("[contenteditable], button, input"))
      expect(takesTheKey(target)).toBe(false);
    expect(
      takesTheKey(document.querySelector("[data-chat-composer-stack] [contenteditable]")!),
    ).toBe(true);
    elsewhere.remove();
    const pressUntilIn = (bot: string, press: () => Promise<void>) =>
      vi.waitFor(
        async () => {
          const arrived = () => expect(router.state.location.pathname).toContain(bot);
          if (router.state.location.pathname.includes(bot)) return;
          await press();
          await vi.waitFor(arrived, { timeout: 500 });
        },
        { timeout: 10_000 },
      );
    await pressUntilIn("round-remi", () => userEvent.keyboard(chord));
    await expect.element(page.getByRole("button", { name: /Later, open Scout/ })).toBeVisible();

    replaceFakeThread({
      ...threadWithHistory("round-remi", 1),
      title: "Remi",
      botConfig: remi.botConfig,
    });
    const next = page.getByRole("button", { name: /Next: Scout/ });
    await expect.element(next).toBeVisible();
    await pressUntilIn("round-scout", () => userEvent.click(next, { timeout: 2_000 }));
    expect(dispatchedCommands().some((command) => command.type === "runtime-request.respond")).toBe(
      false,
    );
  });

  it("answers a worker's question from its Bot's chat, and opens the worker with a way back", async () => {
    using _style = useStylesheet();
    const scout = { ...threadWithHistory("bot-scout", 1), title: "Scout", botConfig: BOT };
    const worker = {
      ...botAskingThread("worker-asking"),
      title: "Pick the schema style",
      botConfig: undefined,
      workerOf: ThreadId.make("bot-scout"),
    };
    using _env = installFakeEnvironment([botThread(), scout, worker], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 900);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    await userEvent.click(page.getByRole("button", { name: /^Scout/ }));
    const card = page.getByRole("list", { name: "Needs you" });
    await expect.element(card.getByText(QUESTION)).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Details" }));
    await userEvent.click(card.getByRole("button", { name: "Open thread" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("worker-asking"));
    await userEvent.click(page.getByRole("button", { name: "Back to Scout" }));
    await userEvent.click(card.getByRole("button", { name: /Strict schemas/ }));
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
      ).toMatchObject([{ threadId: "worker-asking", answers: { choice: "strict" } }]),
    );
    await expect.element(card.getByText("Answered: Strict schemas (Recommended)")).toBeVisible();
  });

  it("goes back to a worker's first question from its second", async () => {
    using _style = useStylesheet();
    const scout = { ...threadWithHistory("bot-scout", 1), title: "Scout", botConfig: BOT };
    const asking = botAskingThread("worker-asking");
    const worker = {
      ...asking,
      botConfig: undefined,
      workerOf: ThreadId.make("bot-scout"),
      items: asking.items.map((item) =>
        item.type === "user_input_request"
          ? {
              ...item,
              questions: item.questions.flatMap((question) => [
                question,
                { ...question, id: "second", question: "Which table goes first?" },
              ]),
            }
          : item,
      ),
    };
    using _env = installFakeEnvironment([scout, worker], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 900);
    const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-scout`);
    await using _screen = screen;

    const card = page.getByRole("list", { name: "Needs you" });
    await userEvent.click(card.getByRole("button", { name: /Strict schemas/ }));
    await expect.element(card.getByText("Which table goes first?")).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Back" }));
    await expect.element(card.getByText(QUESTION)).toBeVisible();
  });

  it("says in the Bot's row and chat that its worker on another computer waits", async () => {
    using _style = useStylesheet();
    const scout = {
      ...threadWithHistory("bot-scout", 1),
      title: "Scout",
      botConfig: {
        ...BOT,
        openWork: [
          {
            id: "far",
            title: "Sort the invoices",
            threadId: ThreadId.make("far-worker"),
            environmentId: EnvironmentId.make("far-computer"),
            machine: "Workshop PC",
            state: "needsInput" as const,
            startedAt: "2026-01-01T00:00:00.000Z",
            changedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    };
    using _env = installFakeEnvironment([botThread(), scout]);
    using _layout = useLayout("conversations");
    await page.viewport(1280, 900);
    const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    const row = page.getByRole("button", { name: /^Scout/ });
    await expect.element(row.getByText("Needs your input: Sort the invoices")).toBeVisible();
    await userEvent.click(row);
    const card = page.getByRole("list", { name: "Needs you" });
    await expect.element(card.getByText(/Sort the invoices/).first()).toBeVisible();
  });

  it("shows an approval's push hooks and reason in the chat before it can be approved", async () => {
    using _style = useStylesheet();
    using _env = installFakeEnvironment([botApprovingThread()], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(1280, 760);
    const { screen } = await openApp("/bots");
    await using _screen = screen;

    await expect.element(page.getByText("release/1.4").first()).toBeVisible();
    await expect.element(page.getByText(".husky/pre-push")).toBeVisible();
    await expect.element(page.getByText(PUSH_REASON)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^Approve/ }).first());
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().find((command) => command.type === "runtime-request.respond"),
      ).toMatchObject({ requestId: "bot-approving-request", decision: "accept" }),
    );
  });

  it("closes a phone's list when a Bot's row opens its chat", async () => {
    using _style = useStylesheet();
    const asking = { ...botAskingThread("phone-asking"), title: "Scout" };
    using _env = installFakeEnvironment([botThread(), asking], { acceptCommands: true });
    using _layout = useLayout("conversations");
    await page.viewport(390, 844);
    const { router, screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    await userEvent.click(page.getByRole("button", { name: "Toggle main sidebar" }));
    await userEvent.click(page.getByRole("button", { name: /^Scout/ }));
    await vi.waitFor(() => expect(router.state.location.pathname).toContain("phone-asking"));
    const sheet = document.querySelector('[data-mobile="true"][data-sidebar="sidebar"]');
    await vi.waitFor(() => expect(sheet?.hasAttribute("data-open")).toBe(false));
  });

  it("marks a Bot's message as unread without letting it speak", async () => {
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
    const { screen } = await openApp(`/${ENVIRONMENT_ID}/bot-layout`);
    await using _screen = screen;

    await expect.element(page.getByRole("button", { name: /New message.*Remi/ })).toBeVisible();
    expect(speaking().map((bubble) => bubble.textContent)).toEqual([
      expect.stringContaining("Scout"),
    ]);
  });
});
