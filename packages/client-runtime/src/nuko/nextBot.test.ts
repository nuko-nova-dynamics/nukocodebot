import { describe, expect, it } from "vite-plus/test";

import { nukoHeldOffer, nukoNextWaiting } from "./nextBot.ts";

const order = ["atlas", "juniper", "marlow", "wren"];

describe("nukoNextWaiting", () => {
  it("goes down the list from the open Bot and starts again at the top", () => {
    const waiting = new Set(["atlas", "marlow"]);
    expect(nukoNextWaiting({ order, waiting, here: "juniper" })).toBe("marlow");
    expect(nukoNextWaiting({ order, waiting, here: "marlow" })).toBe("atlas");
    expect(nukoNextWaiting({ order, waiting, here: "wren" })).toBe("atlas");
  });

  it("never offers the open Bot, and offers one the list does not show", () => {
    expect(nukoNextWaiting({ order, waiting: new Set(["wren"]), here: "wren" })).toBeNull();
    expect(nukoNextWaiting({ order, waiting: new Set(["pim"]), here: "wren" })).toBe("pim");
  });
});

describe("nukoHeldOffer", () => {
  it("keeps the offer while that Bot waits or the pointer is on it", () => {
    const waiting = new Set(["atlas", "marlow"]);
    const offer = { held: "marlow", next: "atlas", waiting, pointing: false };
    expect(nukoHeldOffer(offer)).toBe("marlow");
    expect(nukoHeldOffer({ ...offer, waiting: new Set(["atlas"]) })).toBe("atlas");
    expect(nukoHeldOffer({ ...offer, waiting: new Set(["atlas"]), pointing: true })).toBe("marlow");
  });
});
