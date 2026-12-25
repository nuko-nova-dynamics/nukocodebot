import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { TimelineRowCtx, type TimelineRow } from "../../components/chat/timelineRowContext";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({ report: vi.fn() }));

// The reporter's own once-per-message rule is the client runtime's; here each sighting counts.
vi.mock(import("@t3tools/client-runtime/nuko/bot-chat"), async (original) => ({
  ...(await original()),
  createNukoMessageSeenReporter: () => mocks.report,
}));

import { NukoStandbyStatus } from "../standby/NukoBotStandby";
import { nukoSentMessageSeen } from "./NukoMessageSeen";
import { nukoMarkSentMessageRow } from "./sentMessageRows.logic";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-seen"),
  threadId: ThreadId.make("bot-seen"),
};

function setup() {
  mocks.report.mockReset();
}

const reportedItems = () =>
  mocks.report.mock.calls.map(([, message]) => (message as { itemId: string }).itemId);

/** Resolves after the next intersection update, which delivers the watcher's observer first. */
const intersectionsDelivered = (element: Element) =>
  new Promise<void>((resolve) => {
    const observer = new IntersectionObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(element);
  });

function Chat(props: {
  readonly itemId: string;
  readonly offset: number;
  readonly bubbleHeight?: number;
  readonly paneHeight?: number;
}) {
  const row = nukoMarkSentMessageRow({ kind: "message", id: props.itemId }) as TimelineRow;
  return (
    <AppAtomRegistryProvider>
      <TimelineRowCtx value={{ threadRef } as never}>
        <div data-testid="scroller" style={{ height: props.paneHeight ?? 200, overflowY: "auto" }}>
          <div style={{ height: props.offset }} />
          <div style={{ height: props.bubbleHeight ?? 80 }}>
            Sent message
            {nukoSentMessageSeen(row)}
          </div>
          <div style={{ height: 400 }} />
        </div>
      </TimelineRowCtx>
    </AppAtomRegistryProvider>
  );
}

it("reports a sent bubble once it scrolls on screen, and not while it is off screen", async () => {
  setup();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(<Chat itemId="item-scrolled" offset={1000} />);
  const scroller = screen.getByTestId("scroller").element();
  const bubble = screen.getByText("Sent message").element();

  await intersectionsDelivered(bubble);
  expect(reportedItems()).toEqual([]);

  scroller.scrollTop = 950;
  await vi.waitFor(() => expect(reportedItems()).toEqual(["item-scrolled"]));
});

it("waits for the window to have focus before reporting a bubble on screen", async () => {
  setup();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await using screen = await render(<Chat itemId="item-unfocused" offset={0} />);
  window.dispatchEvent(new Event("blur"));

  await intersectionsDelivered(screen.getByText("Sent message").element());
  expect(reportedItems()).toEqual([]);

  focus.mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(reportedItems()).toEqual(["item-unfocused"]));
  focus.mockRestore();
});

it("reports a bubble in a pop-out once that window has focus, whatever the main one has", async () => {
  setup();
  using _main = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const popout = window.open("about:blank", "", "popup")!;
  using focus = vi.spyOn(popout.document, "hasFocus").mockReturnValue(false);
  {
    await using _screen = await render(
      <OwnerWindowContext value={popout}>
        {createPortal(<Chat itemId="item-popout" offset={0} />, popout.document.body)}
      </OwnerWindowContext>,
    );
    const pane = popout.document.querySelector('[data-testid="scroller"]')!;
    await intersectionsDelivered(pane.children[1]!);
    await intersectionsDelivered(pane.children[1]!);
    window.dispatchEvent(new Event("focus"));
    expect(reportedItems()).toEqual([]);

    focus.mockReturnValue(true);
    popout.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(reportedItems()).toEqual(["item-popout"]));
  }
  popout.close();
});

it("counts a tall bubble at the new halfway mark after the chat pane shrinks", async () => {
  setup();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(
    <Chat itemId="item-resized" offset={1000} bubbleHeight={1000} paneHeight={400} />,
  );
  const scroller = screen.getByTestId("scroller").element() as HTMLElement;
  const bubble = screen.getByText("Sent message").element();
  // 50 px of the bubble shows: under half of either pane height.
  scroller.scrollTop = 650;
  await intersectionsDelivered(bubble);
  expect(reportedItems()).toEqual([]);

  scroller.style.height = "200px";
  scroller.scrollTop = 850;
  await intersectionsDelivered(bubble);
  expect(reportedItems()).toEqual([]);
  // 150 px now shows: over half the 200 px pane, crossing no threshold set for 400 px.
  scroller.scrollTop = 950;
  await vi.waitFor(() => expect(reportedItems()).toEqual(["item-resized"]));
});

it("renders standby approval action and invokes onApprove", async () => {
  const onApprove = vi.fn();
  await using screen = await render(
    <NukoStandbyStatus
      line={{
        label: "Waiting for approval",
        ready: false,
        approval: "pending",
        prompt: "approve",
        promptText: null,
        checkedAt: null,
      }}
      lastCopiedAt={null}
      reason={null}
      approveLabel="Approve standby"
      approving={false}
      onApprove={onApprove}
    />,
  );
  await screen.getByRole("button", { name: "Approve standby" }).click();
  expect(onApprove).toHaveBeenCalledTimes(1);
});

it("shares one IntersectionObserver and caches the scroll pane across many sent bubbles", async () => {
  setup();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const OriginalIO = window.IntersectionObserver;
  let ioConstructions = 0;
  class CountingIO extends OriginalIO {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super(callback, options);
      ioConstructions += 1;
    }
  }
  const origGetComputedStyle = window.getComputedStyle.bind(window);
  let scrollerStyleCalls = 0;
  const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    if (el instanceof HTMLElement && el.dataset.testid === "batch-scroller") {
      scrollerStyleCalls += 1;
    }
    return origGetComputedStyle(el, pseudo);
  });
  window.IntersectionObserver = CountingIO;
  try {
    const rows = Array.from({ length: 20 }, (_, index) =>
      nukoMarkSentMessageRow({ kind: "message", id: `item-batch-${index}` }),
    ) as Array<TimelineRow>;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={{ threadRef } as never}>
          <div data-testid="batch-scroller" style={{ height: 240, overflowY: "auto" }}>
            <div style={{ height: 600 }} />
            {rows.map((row) => (
              <div key={row.id} style={{ height: 60 }}>
                {row.id}
                {nukoSentMessageSeen(row)}
              </div>
            ))}
            <div style={{ height: 400 }} />
          </div>
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );
    expect(ioConstructions).toBe(1);
    expect(scrollerStyleCalls).toBe(1);

    const scroller = screen.getByTestId("batch-scroller").element() as HTMLElement;
    scroller.scrollTop = 600;
    await vi.waitFor(() => expect(reportedItems()).toContain("item-batch-0"));
    expect(reportedItems()).toContain("item-batch-1");
    expect(reportedItems()).toContain("item-batch-2");
    expect(ioConstructions).toBe(1);
  } finally {
    window.IntersectionObserver = OriginalIO;
    styleSpy.mockRestore();
  }
});
