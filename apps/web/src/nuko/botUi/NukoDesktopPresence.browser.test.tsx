import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { RightPanelSheet } from "../../components/RightPanelSheet";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  report: vi.fn(),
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
        permissionAtom: () => Atom.make(() => true),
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

const resetEnv = () => {
  mocks.report.mockReset();
  mocks.sessionGeneration = Atom.make(1);
};

it("reports presence on focus, clears on blur/idle/unmount, ignores programmatic scroll when idle, and refreshes on reconnect/heartbeat", async () => {
  resetEnv();
  using _timers = fakeTimers();
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const id = threadRef.threadId;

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
    expect(calls()).toEqual([id]);

    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    expect(calls()).toEqual([id, null]);

    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    expect(calls()).toEqual([id, null, id]);

    appAtomRegistry.set(mocks.sessionGeneration!, 2);
    vi.advanceTimersByTime(40_000);
    expect(calls()).toEqual([id, null, id, id, id]);

    vi.advanceTimersByTime(20_000);
    expect(calls()).toEqual([id, null, id, id, id, null]);

    // Programmatic scroll and reconnect while idle must not reactivate presence.
    const scroller = screen.getByTestId("scroller").element();
    scroller.scrollTop = 200;
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    appAtomRegistry.set(mocks.sessionGeneration!, 3);
    expect(calls()).toEqual([id, null, id, id, id, null]);

    window.dispatchEvent(new Event("pointerdown"));
    expect(calls()).toEqual([id, null, id, id, id, null, id]);
  }

  expect(calls()).toEqual([id, null, id, id, id, null, id, null]);
});

it("follows the pop-out its chat is drawn in, also when coming back to it after idling", async () => {
  resetEnv();
  using _timers = fakeTimers();
  using _main = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const popout = window.open("about:blank", "", "popup")!;
  using focus = vi.spyOn(popout.document, "hasFocus").mockReturnValue(false);
  const id = threadRef.threadId;
  {
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <OwnerWindowContext value={popout}>
          {createPortal(<NukoDesktopPresence threadRef={threadRef} />, popout.document.body)}
        </OwnerWindowContext>
      </AppAtomRegistryProvider>,
    );
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("focus"));
    expect(calls()).toEqual([]);

    focus.mockReturnValue(true);
    popout.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(30_000);
    expect(calls().every((call) => call === id)).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(calls().at(-1)).toBe(null);

    popout.dispatchEvent(new Event("focus"));
    expect(calls().at(-1)).toBe(id);
  }
  popout.close();
});

it("clears presence when covered by maximized right panel, HiddenThreadContext, or RightPanelSheet, and restores when uncovered", async () => {
  resetEnv();
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const id = threadRef.threadId;

  const tree = (hidden: boolean, sheetOpen: boolean) => (
    <AppAtomRegistryProvider>
      <HiddenThreadContext value={hidden}>
        <div data-testid="chat-column" data-chat-column data-chat-column-maximized-away="false">
          <NukoDesktopPresence threadRef={threadRef} />
        </div>
      </HiddenThreadContext>
      <RightPanelSheet animationDurationMs={0} open={sheetOpen} onClose={() => undefined}>
        <div>Sheet body</div>
      </RightPanelSheet>
    </AppAtomRegistryProvider>
  );

  await using screen = await render(tree(false, false));
  expect(calls()).toEqual([id]);

  // Maximized right panel clears and blocks pointerdown reactivation.
  const column = screen.getByTestId("chat-column").element() as HTMLElement;
  column.setAttribute("data-chat-column-maximized-away", "true");
  column.setAttribute("inert", "");
  await vi.waitFor(() => expect(calls()).toEqual([id, null]));
  window.dispatchEvent(new Event("pointerdown"));
  expect(calls()).toEqual([id, null]);

  column.setAttribute("data-chat-column-maximized-away", "false");
  column.removeAttribute("inert");
  await vi.waitFor(() => expect(calls()).toEqual([id, null, id]));

  // HiddenThreadContext clears and restores.
  await screen.rerender(tree(true, false));
  expect(calls()).toEqual([id, null, id, null]);
  await screen.rerender(tree(false, false));
  expect(calls()).toEqual([id, null, id, null, id]);

  // RightPanelSheet clears, stays silent across heartbeat, and restores on close.
  await screen.rerender(tree(false, true));
  await vi.waitFor(() => expect(calls()).toEqual([id, null, id, null, id, null]));
  vi.advanceTimersByTime(45_000);
  expect(calls()).toEqual([id, null, id, null, id, null]);
  await screen.rerender(tree(false, false));
  await vi.waitFor(() => expect(calls()).toEqual([id, null, id, null, id, null, id]));
});
