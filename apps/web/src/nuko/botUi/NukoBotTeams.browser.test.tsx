import "../../../test/fakeConnection";

import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/components/ChatView";
import stylesheet from "~/index.css?inline";
import { dispatchedCommands, replaceFakeThread } from "../../../test/fakeEnvironment";
import {
  EVERY_BOT_BY_HAND,
  installBotScene,
  openSceneApp,
  sceneBot,
  sceneKey,
} from "../../../test/nukoBotScene";
import { act } from "../../../test/render";

function useStylesheet(): Disposable {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

const rowOf = (name: string) =>
  document.querySelector<HTMLElement>(`[data-nuko-bot-key="${CSS.escape(sceneKey(name))}"]`)!;
const nameOf = (row: Element) =>
  EVERY_BOT_BY_HAND.find((name) => sceneKey(name) === row.getAttribute("data-nuko-bot-key"))!;

function drawn(): ReadonlyArray<string> {
  return [...document.querySelectorAll("[data-nuko-bot-key]")].map((row) => {
    let depth = -1;
    for (let item = row.closest("li"); item !== null;) {
      depth += 1;
      item = item.parentElement?.closest("li") ?? null;
    }
    return `${"- ".repeat(depth)}${nameOf(row)}`;
  });
}

const pointer = (type: string, at: { x: number; y: number }) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    pointerId: 1,
    clientX: at.x,
    clientY: at.y,
  });

const middle = (element: Element) => {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
};

const rowsAtRest = () =>
  vi.waitFor(() => {
    const moving = [...document.querySelectorAll("li:has([data-nuko-bot-key])")].filter(
      (row) => getComputedStyle(row).transform !== "none",
    );
    expect(moving).toEqual([]);
  });

const dropBars = () =>
  [...document.querySelectorAll("li")].filter(
    (row) => getComputedStyle(row, "::before").content !== "none",
  );

async function drag(name: string, target: () => Element, over?: () => void) {
  await rowsAtRest();
  const row = rowOf(name).querySelector("button")!;
  const from = middle(row);
  await act(() => {
    row.dispatchEvent(pointer("pointerdown", from));
    document.dispatchEvent(pointer("pointermove", { x: from.x, y: from.y + 10 }));
  });
  const to = middle(target());
  await act(() => void document.dispatchEvent(pointer("pointermove", to)));
  over?.();
  await act(() => void document.dispatchEvent(pointer("pointerup", to)));
}

const BY_HAND = [
  "Captain",
  "Piper",
  "Ledger",
  "- Abacus",
  "Atlas",
  "Moss",
  "Scout",
  "- Fern",
  "- Egg",
  "Juno",
];

describe("Bots first: teams, groups and pins", () => {
  it("shows each Bot under its manager when every Bot has a place made by hand", async () => {
    using _style = useStylesheet();
    using _scene = installBotScene();
    await page.viewport(1280, 860);
    await using _screen = await openSceneApp();
    await vi.waitFor(() => expect(drawn()).toEqual(BY_HAND));
  });

  it("reorders a team, moves a manager with its team, and keeps both after a reload", async () => {
    using _style = useStylesheet();
    using scene = installBotScene();
    await page.viewport(1280, 860);
    const moved = [
      "Captain",
      "Scout",
      "- Egg",
      "- Fern",
      "Piper",
      "Ledger",
      "- Abacus",
      "Atlas",
      "Moss",
      "Juno",
    ];
    {
      await using _screen = await openSceneApp();
      await vi.waitFor(() => expect(drawn()).toEqual(BY_HAND));
      await drag("Egg", () => rowOf("Fern"));
      await vi.waitFor(() => expect(drawn().slice(6, 9)).toEqual(["Scout", "- Egg", "- Fern"]));
      await drag("Scout", () => rowOf("Piper"));
      await vi.waitFor(() => expect(drawn()).toEqual(moved));
      await drag("Egg", () => rowOf("Juno"));
      expect(drawn()).toEqual(moved);
    }
    expect(scene.savedLayout().unassigned).toHaveLength(EVERY_BOT_BY_HAND.length);
    await using _reloaded = await openSceneApp();
    await vi.waitFor(() => expect(drawn()).toEqual(moved));
  });

  it("folds a team, keeps the Bot in it that waits in sight, and stays folded", async () => {
    using _style = useStylesheet();
    using _scene = installBotScene({ asks: { Egg: "Book the hall for Saturday?" } });
    await page.viewport(1280, 860);
    {
      await using _screen = await openSceneApp();
      await page.getByRole("button", { name: "Hide Scout's Bots" }).click();
      await page.getByRole("button", { name: "Hide Ledger's Bots" }).click();
      await vi.waitFor(() =>
        expect(drawn()).toEqual([
          "Captain",
          "Piper",
          "Ledger",
          "Atlas",
          "Moss",
          "Scout",
          "- Egg",
          "Juno",
        ]),
      );
    }
    await using _reloaded = await openSceneApp();
    await page.getByRole("button", { name: "Show Scout's Bots" }).click();
    await vi.waitFor(() => expect(drawn().slice(5, 8)).toEqual(["Scout", "- Fern", "- Egg"]));
    expect(drawn()).not.toContain("- Abacus");
  });

  it("makes a group from the list, takes a manager in and out with its team", async () => {
    using _style = useStylesheet();
    using scene = installBotScene();
    await page.viewport(1280, 860);
    await using _screen = await openSceneApp();
    await page.getByRole("button", { name: "New group" }).click();
    const name = page.getByRole("textbox", { name: "Group name" });
    await userEvent.fill(name, "Events");
    await userEvent.keyboard("{Enter}");
    const group = () => document.querySelector('section[aria-label="Events"]')!;
    await vi.waitFor(() => expect(group()).not.toBeNull());

    await drag("Scout", () => group().querySelector("ul")!);
    const inGroup = () =>
      [...group().querySelectorAll("[data-nuko-bot-key]")].map((row) => nameOf(row));
    await vi.waitFor(() => expect(inGroup()).toEqual(["Scout", "Fern", "Egg"]));
    expect(scene.savedLayout().sections[0]!.bots).toHaveLength(3);

    await drag("Scout", () => rowOf("Juno"));
    await vi.waitFor(() => expect(inGroup()).toEqual([]));
    await vi.waitFor(() => expect(drawn()).toEqual(BY_HAND));
  });

  it("shows no drop bar where a Bot would go back under its manager", async () => {
    using _style = useStylesheet();
    using scene = installBotScene({
      pinned: ["Scout"],
      sections: [{ name: "Events", bots: ["Juno", "Fern"] }],
    });
    await page.viewport(1280, 860);
    await using _screen = await openSceneApp();
    await vi.waitFor(() => expect(drawn().slice(1, 3)).toEqual(["Scout", "- Egg"]));

    await drag(
      "Atlas",
      () => rowOf("Juno"),
      () => expect(dropBars()).toHaveLength(1),
    );
    await vi.waitFor(() => expect(scene.savedLayout().sections[0]!.bots).toHaveLength(3));

    const saved = scene.savedLayout();
    await drag(
      "Egg",
      () => rowOf("Piper"),
      () => expect(dropBars()).toEqual([]),
    );
    expect(scene.savedLayout()).toEqual(saved);

    await drag(
      "Fern",
      () => rowOf("Piper"),
      () => expect(dropBars()).toEqual([]),
    );
    await vi.waitFor(() => expect(drawn().slice(1, 4)).toEqual(["Scout", "- Egg", "- Fern"]));
  });

  it("shows a waiting Bot of a folded group and says whose it is", async () => {
    using _style = useStylesheet();
    using _scene = installBotScene({
      asks: { Egg: "Book the hall for Saturday?" },
      sections: [{ name: "Events", bots: ["Scout", "Egg", "Fern"], collapsed: true }],
    });
    await page.viewport(1280, 860);
    await using _screen = await openSceneApp();
    await vi.waitFor(() => expect(drawn().slice(0, 2)).toEqual(["Captain", "Egg"]));
    await expect.element(page.getByText("Egg under Scout")).toBeVisible();
    expect(drawn()).not.toContain("Scout");
  });

  it("pins with one click on the row and shows what is pinned and whose it is", async () => {
    using _style = useStylesheet();
    using _scene = installBotScene();
    await page.viewport(1280, 860);
    await using _screen = await openSceneApp();
    await userEvent.hover(rowOf("Egg"));
    const pin = page.getByRole("button", { name: "Pin Egg to the top" });
    await expect.element(pin).toBeVisible();
    await pin.click();
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "thread.pin", threadId: sceneBot("Egg").id }),
      ),
    );
    await act(() => replaceFakeThread(sceneBot("Egg", { pinned: true })));
    await vi.waitFor(() => expect(drawn().slice(0, 3)).toEqual(["Captain", "Egg", "Piper"]));
    await expect.element(page.getByText("under Scout")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Unpin Egg" })).toBeVisible();

    await act(() => replaceFakeThread(sceneBot("Scout", { pinned: true })));
    await vi.waitFor(() =>
      expect(drawn().slice(0, 4)).toEqual(["Captain", "Scout", "- Fern", "- Egg"]),
    );
  });

  it("leaves Classic as it was: one flat list by hand, without the new controls", async () => {
    using _style = useStylesheet();
    using _scene = installBotScene({ settings: { nukoLayout: "classic" } });
    await page.viewport(1280, 860);
    await using _screen = await openSceneApp();
    const names = () =>
      [...document.querySelectorAll('section[aria-label="Bots"] > ul > li > button')]
        .map((button) => EVERY_BOT_BY_HAND.find((name) => button.textContent?.startsWith(name)))
        .filter((name) => name !== undefined);
    await vi.waitFor(() => expect(names()).toEqual(EVERY_BOT_BY_HAND));
    expect(page.getByRole("button", { name: "New group" }).query()).toBeNull();
    expect(document.querySelector("[data-nuko-pin]")).toBeNull();
  });
});
