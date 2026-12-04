import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { RightPanelSheet } from "../../components/RightPanelSheet";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  report: vi.fn(),
  canReport: true,
  sessionGeneration: null as Atom.Writable<number, number> | null,
}));

vi.mock(import("@t3tools/client-runtime/nuko/bot-chat"), async (original) => ({
  ...(await original()),
  createNukoDesktopPresenceReporter: () => mocks.report,
}));

vi.mock(import("../../connection/catalog"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      sessionGenerationAtom: () => {
        mocks.sessionGeneration ??= Atom.make(1);
        return mocks.sessionGeneration;
      },
    },
  };
});

vi.mock(import("./state"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    botChatEnvironment: {
      ...actual.botChatEnvironment,
      setDesktopPresence: {
        ...actual.botChatEnvironment.setDesktopPresence,
        permissionAtom: () => Atom.make(() => mocks.canReport),
      },
    },
  };
});

import { NukoDesktopPresence } from "./NukoDesktopPresence";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-presence"),
  threadId: ThreadId.make("bot-presence"),
};

const calls = () =>
  mocks.report.mock.calls.map(([, target]) => (target as { threadId: string | null }).threadId);

it("reports active presence on focus, clears on blur, ignores programmatic scroll when idle, refreshes on reconnect/heartbeat, and clears on unmount", async () => {
  mocks.report.mockReset();
  mocks.canReport = true;
  mocks.sessionGeneration = Atom.make(1);
  using _timers = fakeTimers();
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <div data-testid="scroller" style={{ height: 100, overflowY: "auto" }}>
          <div style={{ height: 600 }}>
            <NukoDesktopPresence threadRef={threadRef} />
          </div>
        </div>
      </AppAtomRegistryProvider>,
    );
    expect(calls()).toEqual([threadRef.threadId]);

    // Blur clears immediately.
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    expect(calls()).toEqual([threadRef.threadId, null]);

    // Focus re-reports once (debouncing duplicate activity+return listeners).
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    expect(calls()).toEqual([threadRef.threadId, null, threadRef.threadId]);

    // Replacement WebSocket session immediately re-registers active presence without waiting for heartbeat.
    appAtomRegistry.set(mocks.sessionGeneration, 2);
    expect(calls()).toEqual([threadRef.threadId, null, threadRef.threadId, threadRef.threadId]);

    // Heartbeat refreshes presence at 40s without resetting the 60s local idle timer.
    vi.advanceTimersByTime(40_000);
    expect(calls()).toEqual([
      threadRef.threadId,
      null,
      threadRef.threadId,
      threadRef.threadId,
      threadRef.threadId,
    ]);

    // Idle timeout clears presence at 60s of inactivity.
    vi.advanceTimersByTime(20_000);
    expect(calls()).toEqual([
      threadRef.threadId,
      null,
      threadRef.threadId,
      threadRef.threadId,
      threadRef.threadId,
      null,
    ]);

    // Programmatic timeline auto-scroll and reconnect while idle must NOT reactivate presence.
    const scroller = screen.getByTestId("scroller").element();
    scroller.scrollTop = 200;
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    appAtomRegistry.set(mocks.sessionGeneration, 3);
    expect(calls()).toEqual([
      threadRef.threadId,
      null,
      threadRef.threadId,
      threadRef.threadId,
      threadRef.threadId,
      null,
    ]);

    // Genuine user input while focused resumes active presence immediately.
    window.dispatchEvent(new Event("pointerdown"));
    expect(calls()).toEqual([
      threadRef.threadId,
      null,
      threadRef.threadId,
      threadRef.threadId,
      threadRef.threadId,
      null,
      threadRef.threadId,
    ]);
  }

  // Unmounting via `await using` (switching away from the Bot) clears presence immediately.
  expect(calls()).toEqual([
    threadRef.threadId,
    null,
    threadRef.threadId,
    threadRef.threadId,
    threadRef.threadId,
    null,
    threadRef.threadId,
    null,
  ]);
});

it("clears presence when the Bot chat is covered by HiddenThreadContext or maximized right panel, and restores when uncovered", async () => {
  mocks.report.mockReset();
  mocks.canReport = true;
  mocks.sessionGeneration = Atom.make(1);
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  await using screen = await render(
    <AppAtomRegistryProvider>
      <HiddenThreadContext value={false}>
        <div data-testid="chat-column" data-chat-column data-chat-column-maximized-away="false">
          <NukoDesktopPresence threadRef={threadRef} />
        </div>
      </HiddenThreadContext>
    </AppAtomRegistryProvider>,
  );
  expect(calls()).toEqual([threadRef.threadId]);

  // Maximizing the right panel hides the chat column and clears presence immediately.
  const column = screen.getByTestId("chat-column").element() as HTMLElement;
  column.setAttribute("data-chat-column-maximized-away", "true");
  column.setAttribute("inert", "");
  await vi.waitFor(() => expect(calls()).toEqual([threadRef.threadId, null]));

  // Clicks elsewhere while covered must not reactivate the hidden Bot chat.
  window.dispatchEvent(new Event("pointerdown"));
  expect(calls()).toEqual([threadRef.threadId, null]);

  // Un-maximizing restores presence immediately.
  column.setAttribute("data-chat-column-maximized-away", "false");
  column.removeAttribute("inert");
  await vi.waitFor(() => expect(calls()).toEqual([threadRef.threadId, null, threadRef.threadId]));

  // Covering with Settings/Usage via HiddenThreadContext clears presence immediately.
  await screen.rerender(
    <AppAtomRegistryProvider>
      <HiddenThreadContext value={true}>
        <div data-testid="chat-column" data-chat-column data-chat-column-maximized-away="false">
          <NukoDesktopPresence threadRef={threadRef} />
        </div>
      </HiddenThreadContext>
    </AppAtomRegistryProvider>,
  );
  expect(calls()).toEqual([threadRef.threadId, null, threadRef.threadId, null]);

  // Returning from Settings/Usage restores presence immediately.
  await screen.rerender(
    <AppAtomRegistryProvider>
      <HiddenThreadContext value={false}>
        <div data-testid="chat-column" data-chat-column data-chat-column-maximized-away="false">
          <NukoDesktopPresence threadRef={threadRef} />
        </div>
      </HiddenThreadContext>
    </AppAtomRegistryProvider>,
  );
  expect(calls()).toEqual([threadRef.threadId, null, threadRef.threadId, null, threadRef.threadId]);
});

it("clears presence when covered by the narrow workspace RightPanelSheet and restores when closed", async () => {
  mocks.report.mockReset();
  mocks.canReport = true;
  mocks.sessionGeneration = Atom.make(1);
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  await using screen = await render(
    <AppAtomRegistryProvider>
      <div>
        <NukoDesktopPresence threadRef={threadRef} />
      </div>
      <RightPanelSheet animationDurationMs={0} open={false} onClose={() => undefined}>
        <div>Sheet body</div>
      </RightPanelSheet>
    </AppAtomRegistryProvider>,
  );
  expect(calls()).toEqual([threadRef.threadId]);

  await screen.rerender(
    <AppAtomRegistryProvider>
      <div>
        <NukoDesktopPresence threadRef={threadRef} />
      </div>
      <RightPanelSheet animationDurationMs={0} open={true} onClose={() => undefined}>
        <div>Sheet body</div>
      </RightPanelSheet>
    </AppAtomRegistryProvider>,
  );
  await vi.waitFor(() => expect(calls()).toEqual([threadRef.threadId, null]));

  // Advancing past the 40s heartbeat interval while the sheet is open must not re-report presence.
  vi.advanceTimersByTime(45_000);
  expect(calls()).toEqual([threadRef.threadId, null]);

  await screen.rerender(
    <AppAtomRegistryProvider>
      <div>
        <NukoDesktopPresence threadRef={threadRef} />
      </div>
      <RightPanelSheet animationDurationMs={0} open={false} onClose={() => undefined}>
        <div>Sheet body</div>
      </RightPanelSheet>
    </AppAtomRegistryProvider>,
  );
  await vi.waitFor(() => expect(calls()).toEqual([threadRef.threadId, null, threadRef.threadId]));
});

it("keeps presence active when a non-modal Popover opens over the readable Bot chat", async () => {
  mocks.report.mockReset();
  mocks.canReport = true;
  mocks.sessionGeneration = Atom.make(1);
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  await using screen = await render(
    <AppAtomRegistryProvider>
      <div>
        <NukoDesktopPresence threadRef={threadRef} />
        <Popover open={true}>
          <PopoverTrigger>Details</PopoverTrigger>
          <PopoverPopup>Bot details</PopoverPopup>
        </Popover>
      </div>
    </AppAtomRegistryProvider>,
  );
  await vi.waitFor(() => expect(screen.getByText("Bot details").element()).toBeTruthy());
  expect(calls()).toEqual([threadRef.threadId]);
});

it("reports nothing when permissionAtom denies desktop presence", async () => {
  mocks.report.mockReset();
  mocks.canReport = false;
  mocks.sessionGeneration = Atom.make(1);
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <NukoDesktopPresence threadRef={threadRef} />
    </AppAtomRegistryProvider>,
  );
  expect(calls()).toEqual([]);
});
