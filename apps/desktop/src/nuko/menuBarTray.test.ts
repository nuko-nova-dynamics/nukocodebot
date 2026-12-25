import type { NukoMenuBarBot } from "@t3tools/contracts/nuko/menuBar";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import { nukoMenuBarMenuTemplate } from "./menuBarTray.ts";

const handlers = { openBot: vi.fn(), openApp: vi.fn(), icon: () => undefined };
const bot: NukoMenuBarBot = {
  environmentId: "env",
  threadId: "bot",
  title: "Research & Development",
  state: "attention",
  needsYou: 2,
  icon: null,
};

describe("nukoMenuBarMenuTemplate", () => {
  it("lists each Bot with its status and opens it on click", () => {
    const [row] = nukoMenuBarMenuTemplate([bot], handlers);
    // A single & would mark a mnemonic and vanish from the label.
    expect(row).toMatchObject({ label: "Research && Development", sublabel: "2 need you" });
    row!.click!(undefined as never, undefined, undefined as never);
    expect(handlers.openBot).toHaveBeenCalledWith(bot);
  });

  it("says to open Nuko once no window reports the Bots", () => {
    const [row] = nukoMenuBarMenuTemplate(null, handlers);
    expect(row).toMatchObject({ label: "Open Nuko to see your Bots", enabled: false });
  });
});
