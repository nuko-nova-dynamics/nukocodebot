import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { nukoEmptySidebarLayout, type NukoRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  threadContextDropTargetProps,
  useThreadContextDragGhost,
  useThreadContextDrop,
} from "~/components/chat/threadContextDrag";
import {
  droppedThreadContextRecord,
  type ThreadContextDropRef,
} from "~/components/chat/threadContextDrop.logic";
import { act, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  pinThread: vi.fn(),
  reorderPinnedThread: vi.fn(),
  moveBotThenUnpin: vi.fn(),
  readEnvironmentScope: vi.fn<(environmentId: EnvironmentId) => boolean>(() => true),
}));

vi.mock(import("~/hooks/useThreadActions"), () => ({
  useThreadActions: (() => ({
    pinThread: mocks.pinThread,
    reorderPinnedThread: mocks.reorderPinnedThread,
  })) as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: mocks.readEnvironmentScope,
}));

vi.mock(import("./botMenu"), async (original) => ({
  ...(await original()),
  nukoMoveBotThenUnpin: mocks.moveBotThenUnpin,
}));

import { NukoBotRoster } from "./NukoBotRoster";

const ENV_ID = EnvironmentId.make("env-home");
const READONLY_ENV_ID = EnvironmentId.make("env-readonly");
const COMPOSER_ENV_ID = EnvironmentId.make("env-home");

function makeBot(
  id: string,
  title: string,
  pinnedAt: string | null = null,
  environmentId: EnvironmentId = ENV_ID,
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId,
    title,
    pinnedAt,
    pinOrderKey: null,
  } as EnvironmentThreadShell;
}

function makeEntry(bot: EnvironmentThreadShell) {
  return {
    key: scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id)),
    bot,
    depth: 0,
  };
}

function pointer(type: string, values: PointerEventInit = {}) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    button: 0,
    pointerId: 1,
    buttons: type === "pointerup" ? 0 : 1,
    ...values,
  });
}

function Harness(props: {
  readonly roster: NukoRoster<EnvironmentThreadShell>;
  readonly whole?: NukoRoster<EnvironmentThreadShell>;
  readonly leading?: ReadonlyArray<EnvironmentThreadShell>;
  readonly canEdit?: boolean;
  readonly speaking?: ReadonlySet<string>;
  readonly onDrop: (refs: ReadonlyArray<ThreadContextDropRef>) => void;
}) {
  const dropRef = useRef<HTMLDivElement | null>(null);
  const ghost = useThreadContextDragGhost();
  useThreadContextDrop(dropRef, COMPOSER_ENV_ID, "composer-1", (refs, isActive) => {
    if (isActive()) props.onDrop(refs);
  });
  return (
    <div style={{ display: "flex", gap: 20, width: 340, height: 240 }}>
      <div style={{ width: 140 }}>
        <NukoBotRoster
          roster={props.roster}
          {...(props.whole === undefined ? {} : { whole: props.whole })}
          {...(props.leading === undefined ? {} : { leading: props.leading })}
          canEdit={props.canEdit ?? true}
          {...(props.speaking === undefined ? {} : { speaking: props.speaking })}
          render={{
            // Unwrapped names keep row heights, and so the drag geometry, the same in every font.
            bot: (entry) => (
              <button type="button" style={{ whiteSpace: "nowrap" }}>
                {entry.bot.title}
              </button>
            ),
            dragged: (bot) => <div data-testid="roster-overlay">{bot.title}</div>,
          }}
          footer={null}
        />
      </div>
      <div
        ref={dropRef}
        data-testid="composer-drop"
        style={{ width: 160, height: 160 }}
        {...threadContextDropTargetProps()}
      />
      <div data-testid="context-ghost">{ghost ? `${ghost.title}:${ghost.count}` : ""}</div>
    </div>
  );
}

async function dragElementTo(source: Element, target: { x: number; y: number }) {
  const rect = source.getBoundingClientRect();
  const startX = rect.left + rect.width / 2;
  const startY = rect.top + rect.height / 2;
  await act(() => {
    source.dispatchEvent(pointer("pointerdown", { clientX: startX, clientY: startY }));
    // Move past activation distance while inside the roster first, then across to target.
    document.dispatchEvent(pointer("pointermove", { clientX: startX + 12, clientY: startY }));
    document.dispatchEvent(pointer("pointermove", { clientX: target.x, clientY: target.y }));
  });
}

async function releaseAt(point: { x: number; y: number }) {
  await act(() => {
    document.dispatchEvent(pointer("pointerup", { clientX: point.x, clientY: point.y }));
  });
}

describe("NukoBotRoster thread context drag", () => {
  it("shows a Bot that asks in its own place, even in a folded section or among the hidden", async () => {
    const [ada, bo, cy, di] = ["Ada", "Bo", "Cy", "Di"].map((name) =>
      makeEntry(makeBot(name.toLowerCase(), name)),
    );
    const roster = {
      pinned: [],
      sections: [{ id: "work", name: "Work", collapsed: true, entries: [ada!, bo!] }],
      unassigned: [cy!],
      hidden: [di!],
    };
    const names = () =>
      [...document.querySelectorAll("li button")].map((button) => button.textContent);
    await using screen = await render(<Harness roster={roster} onDrop={() => undefined} />);
    expect(names()).toEqual(["Cy"]);
    await screen.rerender(
      <Harness roster={roster} speaking={new Set([bo!.key, di!.key])} onDrop={() => undefined} />,
    );
    expect(names()).toEqual(["Bo", "Cy", "Di"]);
  });

  it("keeps the place of a Bot that leads the list for now when another is moved", async () => {
    const [ada, bo, cy] = ["Ada", "Bo", "Cy"].map((name) =>
      makeEntry(makeBot(name.toLowerCase(), name)),
    );
    const rest = { pinned: [], sections: [], hidden: [] };
    await using screen = await render(
      <Harness
        roster={{ ...rest, unassigned: [bo!, cy!] }}
        whole={{ ...rest, unassigned: [ada!, bo!, cy!] }}
        onDrop={() => undefined}
      />,
    );
    mocks.moveBotThenUnpin.mockReset();
    const middle = (name: string) => {
      const rect = screen.getByRole("button", { name }).element().getBoundingClientRect();
      return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    };
    const from = middle("Cy");
    await act(() => {
      screen
        .getByRole("button", { name: "Cy" })
        .element()
        .dispatchEvent(pointer("pointerdown", from));
      document.dispatchEvent(pointer("pointermove", { ...from, clientY: from.clientY - 12 }));
    });
    const over = middle("Bo");
    await act(() => document.dispatchEvent(pointer("pointermove", over)));
    await releaseAt({ x: over.clientX, y: over.clientY });
    const edit = mocks.moveBotThenUnpin.mock.calls[0]![1];
    const now = "2026-12-24T00:00:00.000Z";
    const before = { ...nukoEmptySidebarLayout(now), unassigned: [ada!.key, bo!.key, cy!.key] };
    expect(edit(before, now).unassigned).toEqual([ada!.key, cy!.key, bo!.key]);
  });

  it("drops the same ScopedThreadRef payload as a thread row for a Bot row", async () => {
    mocks.pinThread.mockReset();
    mocks.reorderPinnedThread.mockReset();
    const bot = makeBot("bot-atlas", "Atlas");
    const entry = makeEntry(bot);
    const dropped: Array<ReadonlyArray<ThreadContextDropRef>> = [];

    await using screen = await render(
      <Harness
        roster={{ pinned: [], sections: [], unassigned: [entry], hidden: [] }}
        onDrop={(refs) => dropped.push(refs)}
      />,
    );

    const botButton = screen.getByRole("button", { name: "Atlas" }).element();
    const composer = screen.getByTestId("composer-drop").element();
    const composerRect = composer.getBoundingClientRect();
    const dropPoint = {
      x: composerRect.left + composerRect.width / 2,
      y: composerRect.top + composerRect.height / 2,
    };

    await dragElementTo(botButton, dropPoint);

    expect(screen.getByTestId("context-ghost").element().textContent).toBe("Atlas:1");
    expect(composer.getAttribute("data-thread-context-over")).toBe("true");
    expect(screen.container.querySelector('[data-testid="roster-overlay"]')).toBeNull();

    await releaseAt(dropPoint);

    // Matches the exact payload a regular thread row sends from parseScopedThreadKey(threadKey).
    const expectedThreadRowPayload = [parseScopedThreadKey(entry.key)!];
    expect(dropped).toEqual([expectedThreadRowPayload]);
    expect(droppedThreadContextRecord(dropped[0]![0]!, bot)).toMatchObject({
      kind: "thread",
      environmentId: ENV_ID,
      threadId: bot.id,
      title: "Atlas",
    });
    expect(screen.getByTestId("context-ghost").element().textContent).toBe("");
    expect(composer.getAttribute("data-thread-context-over")).toBeNull();
    expect(mocks.pinThread).not.toHaveBeenCalled();
    expect(mocks.reorderPinnedThread).not.toHaveBeenCalled();
  });

  it("drops the Bot's thread payload from a pinned tile and from Hidden Bots", async () => {
    const pinnedBot = makeBot("bot-pinned", "Pinned Nico", "2026-12-08T00:00:00.000Z");
    const hiddenBot = makeBot("bot-hidden", "Hidden Scout");
    const dropped: Array<ReadonlyArray<ThreadContextDropRef>> = [];

    await using screen = await render(
      <Harness
        roster={{
          pinned: [makeEntry(pinnedBot)],
          sections: [],
          unassigned: [],
          hidden: [makeEntry(hiddenBot)],
        }}
        onDrop={(refs) => dropped.push(refs)}
      />,
    );

    const composerRect = screen.getByTestId("composer-drop").element().getBoundingClientRect();
    const dropPoint = {
      x: composerRect.left + composerRect.width / 2,
      y: composerRect.top + composerRect.height / 2,
    };

    await dragElementTo(screen.getByRole("button", { name: "Pinned Nico" }).element(), dropPoint);
    await releaseAt(dropPoint);

    await screen.getByRole("button", { name: /Hidden Bots/ }).click();
    await dragElementTo(screen.getByRole("button", { name: "Hidden Scout" }).element(), dropPoint);
    await releaseAt(dropPoint);

    expect(dropped).toEqual([
      [scopeThreadRef(pinnedBot.environmentId, pinnedBot.id)],
      [scopeThreadRef(hiddenBot.environmentId, hiddenBot.id)],
    ]);
  });

  it("drags a Bot that leads the list for now into a chat", async () => {
    const leading = makeBot("bot-waits", "Waiting Ada");
    const rest = { pinned: [], sections: [], unassigned: [], hidden: [] };
    const dropped: Array<ReadonlyArray<ThreadContextDropRef>> = [];
    await using screen = await render(
      <Harness
        roster={rest}
        whole={{ ...rest, unassigned: [makeEntry(leading)] }}
        leading={[leading]}
        onDrop={(refs) => dropped.push(refs)}
      />,
    );
    const box = screen.getByTestId("composer-drop").element().getBoundingClientRect();
    const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    await dragElementTo(screen.getByRole("button", { name: "Waiting Ada" }).element(), point);
    await releaseAt(point);
    expect(dropped).toEqual([[scopeThreadRef(leading.environmentId, leading.id)]]);

    mocks.pinThread.mockClear();
    mocks.moveBotThenUnpin.mockClear();
    const row = screen.getByRole("button", { name: "Waiting Ada" }).element();
    const { left, top, height } = row.getBoundingClientRect();
    const beside = { x: left + 30, y: top + height / 2 };
    await dragElementTo(row, beside);
    await releaseAt(beside);
    expect(mocks.pinThread).not.toHaveBeenCalled();
    expect(mocks.moveBotThenUnpin).not.toHaveBeenCalled();
  });

  it("still drags a Bot into the composer when roster editing is disabled", async () => {
    const bot = makeBot("bot-readonly", "ReadOnly Bot");
    const dropped: Array<ReadonlyArray<ThreadContextDropRef>> = [];

    await using screen = await render(
      <Harness
        canEdit={false}
        roster={{ pinned: [], sections: [], unassigned: [makeEntry(bot)], hidden: [] }}
        onDrop={(refs) => dropped.push(refs)}
      />,
    );

    const composerRect = screen.getByTestId("composer-drop").element().getBoundingClientRect();
    const dropPoint = {
      x: composerRect.left + composerRect.width / 2,
      y: composerRect.top + composerRect.height / 2,
    };

    await dragElementTo(screen.getByRole("button", { name: "ReadOnly Bot" }).element(), dropPoint);
    await releaseAt(dropPoint);

    expect(dropped).toEqual([[scopeThreadRef(bot.environmentId, bot.id)]]);
  });

  it("clears context drag state without dropping when dragged back into the roster", async () => {
    const bot = makeBot("bot-return", "Return Bot");
    const dropped: Array<ReadonlyArray<ThreadContextDropRef>> = [];

    await using screen = await render(
      <Harness
        roster={{ pinned: [], sections: [], unassigned: [makeEntry(bot)], hidden: [] }}
        onDrop={(refs) => dropped.push(refs)}
      />,
    );

    const botButton = screen.getByRole("button", { name: "Return Bot" }).element();
    const botRect = botButton.getBoundingClientRect();
    const composerRect = screen.getByTestId("composer-drop").element().getBoundingClientRect();
    const outsidePoint = {
      x: composerRect.left + composerRect.width / 2,
      y: composerRect.top + composerRect.height / 2,
    };
    const insidePoint = {
      x: botRect.left + botRect.width / 2,
      y: botRect.top + botRect.height / 2,
    };

    await dragElementTo(botButton, outsidePoint);
    expect(screen.getByTestId("context-ghost").element().textContent).toBe("Return Bot:1");

    await act(() => {
      document.dispatchEvent(
        pointer("pointermove", { clientX: insidePoint.x, clientY: insidePoint.y }),
      );
    });
    expect(screen.getByTestId("context-ghost").element().textContent).toBe("");

    await releaseAt(insidePoint);
    expect(dropped).toEqual([]);
  });

  it("keeps read-only Bot rows droppable when reordering a movable Bot", async () => {
    mocks.moveBotThenUnpin.mockReset();
    mocks.readEnvironmentScope.mockImplementation((envId) => envId !== READONLY_ENV_ID);
    const readonlyBot = makeBot("bot-readonly", "ReadOnly Bot", null, READONLY_ENV_ID);
    const middleBot = makeBot("bot-middle", "Middle Bot");
    const movableBot = makeBot("bot-movable", "Movable Bot");
    const dropped: Array<ReadonlyArray<ThreadContextDropRef>> = [];

    try {
      await using screen = await render(
        <Harness
          roster={{
            pinned: [],
            sections: [],
            unassigned: [makeEntry(readonlyBot), makeEntry(middleBot), makeEntry(movableBot)],
            hidden: [],
          }}
          onDrop={(refs) => dropped.push(refs)}
        />,
      );

      const movableButton = screen.getByRole("button", { name: "Movable Bot" }).element();
      const movableRect = movableButton.getBoundingClientRect();
      const startX = movableRect.left + movableRect.width / 2;
      const startY = movableRect.top + movableRect.height / 2;
      await act(() => {
        movableButton.dispatchEvent(pointer("pointerdown", { clientX: startX, clientY: startY }));
        document.dispatchEvent(pointer("pointermove", { clientX: startX, clientY: startY - 12 }));
      });

      // Starting a drag opens the "Drop here to pin" slot above the list; measure after layout.
      const readonlyRect = screen
        .getByRole("button", { name: "ReadOnly Bot" })
        .element()
        .getBoundingClientRect();
      const targetPoint = {
        x: readonlyRect.left + readonlyRect.width / 2,
        y: readonlyRect.top + readonlyRect.height / 2,
      };
      await act(() => {
        document.dispatchEvent(
          pointer("pointermove", { clientX: targetPoint.x, clientY: targetPoint.y }),
        );
      });
      await releaseAt(targetPoint);

      expect(dropped).toEqual([]);
      expect(mocks.moveBotThenUnpin).toHaveBeenCalledTimes(1);
      const edit = mocks.moveBotThenUnpin.mock.calls[0]![1] as (
        current: ReturnType<typeof nukoEmptySidebarLayout>,
        now: string,
      ) => ReturnType<typeof nukoEmptySidebarLayout>;
      const next = edit(
        nukoEmptySidebarLayout("2026-12-08T00:00:00.000Z"),
        "2026-12-08T00:01:00.000Z",
      );
      expect(next.unassigned[0]).toBe(makeEntry(movableBot).key);
    } finally {
      mocks.readEnvironmentScope.mockImplementation(() => true);
    }
  });
});
