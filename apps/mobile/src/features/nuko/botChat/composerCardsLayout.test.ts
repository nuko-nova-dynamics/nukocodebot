import { describe, expect, it } from "vite-plus/test";

import {
  deriveNukoComposerCardsMaxHeight,
  deriveNukoComposerSlotMaxHeight,
} from "./composerCardsLayout";

/** An iPhone with a translucent header; the keyboard covers the message box's 34pt bottom padding. */
const iphone = {
  screenAreaHeight: 852,
  navigationHeaderHeight: 98,
  bottomInset: 0,
  keyboardOffset: 34,
  aboveHeight: 0,
};
/** A compact iPhone with an opaque header. */
const compact = {
  screenAreaHeight: 667,
  navigationHeaderHeight: 64,
  bottomInset: 0,
  keyboardOffset: 34,
};
const closed = { keyboardHeight: 0, keyboardProgress: 0 };
const open = { keyboardHeight: 336, keyboardProgress: 1 };

describe("Room for the cards above the message box", () => {
  it("follows the keyboard up, mid-way and down", () => {
    const at = (keyboard: { keyboardHeight: number; keyboardProgress: number }) =>
      deriveNukoComposerCardsMaxHeight({ ...iphone, ...keyboard, belowHeight: 140 });
    // Closed: 40% of the 754pt under the header.
    expect(at(closed)).toBeCloseTo(754 * 0.4);
    // Half way: the visible height shrinks with the keyboard.
    expect(at({ keyboardHeight: 168, keyboardProgress: 0.5 })).toBeCloseTo((754 - 168) * 0.4);
    expect(at(open)).toBeCloseTo((754 - 336) * 0.4);
    // A hardware keyboard's bar shorter than the padding it covers never lifts the stack.
    expect(at({ keyboardHeight: 24, keyboardProgress: 1 })).toBeCloseTo((754 - 24) * 0.4);
    expect(at(closed)).toBeCloseTo(754 * 0.4);
  });

  // Codex round 13: large text and a long draft made the stack below the cards tall.
  it("never takes more than the stack below leaves under the header, keyboard up", () => {
    const maxHeight = deriveNukoComposerCardsMaxHeight({ ...iphone, ...open, belowHeight: 360 });
    // The stack rises by the keyboard less the 34pt padding it covers: 852 - 98 - 302 - 360 - 12.
    expect(maxHeight).toBe(80);
  });

  // Codex round 14: the room ran out, then the draft was deleted.
  it("gives the room back as the stack below shrinks", () => {
    const at = (belowHeight: number) =>
      deriveNukoComposerCardsMaxHeight({
        screenAreaHeight: 500,
        navigationHeaderHeight: 0,
        bottomInset: 0,
        keyboardOffset: 0,
        aboveHeight: 0,
        ...closed,
        belowHeight,
      });
    expect(at(200)).toBe(200);
    expect(at(460)).toBe(28);
    expect(at(512)).toBe(0);
    expect(at(200)).toBe(200);
  });

  it("does not count a window the keyboard resized on Android twice", () => {
    const android = {
      navigationHeaderHeight: 0,
      bottomInset: 0,
      keyboardOffset: 0,
      aboveHeight: 0,
      ...closed,
    };
    expect(
      deriveNukoComposerCardsMaxHeight({ ...android, screenAreaHeight: 720, belowHeight: 220 }),
    ).toBeCloseTo(720 * 0.4);
    // The window shrinks for the keyboard; nothing translates, so only the window counts.
    expect(
      deriveNukoComposerCardsMaxHeight({ ...android, screenAreaHeight: 420, belowHeight: 220 }),
    ).toBeCloseTo(420 * 0.4);
    expect(
      deriveNukoComposerCardsMaxHeight({ ...android, screenAreaHeight: 720, belowHeight: 260 }),
    ).toBeCloseTo(720 * 0.4);
  });

  it("subtracts a reserved bottom inset", () => {
    expect(
      deriveNukoComposerCardsMaxHeight({
        screenAreaHeight: 500,
        navigationHeaderHeight: 0,
        bottomInset: 40,
        keyboardOffset: 0,
        aboveHeight: 0,
        ...closed,
        belowHeight: 300,
      }),
    ).toBe(500 - 40 - 300 - 12);
  });

  // Codex round 16: an approval for a long command opened above stranded cards on a compact screen.
  it("leaves the panels above the cards their room", () => {
    const at = (aboveHeight: number, keyboard: typeof closed) =>
      deriveNukoComposerCardsMaxHeight({ ...compact, ...keyboard, aboveHeight, belowHeight: 140 });
    expect(at(0, closed)).toBeCloseTo(603 * 0.4);
    // 667 - 64 - 300 - 140 - 12.
    expect(at(300, closed)).toBe(151);
    expect(at(300, open)).toBe(0);
    expect(at(0, closed)).toBeCloseTo(603 * 0.4);
  });

  // Codex round 16: the stack below grew before its new height was measured.
  it("bounds the cards and the stack below by the room the panels leave, never cutting the stack", () => {
    const slot = (aboveHeight: number, belowHeight: number, keyboard: typeof closed) =>
      deriveNukoComposerSlotMaxHeight({ ...compact, ...keyboard, aboveHeight, belowHeight });
    // The bound does not follow a stale measurement of the stack below: layout shrinks the cards.
    expect(slot(300, 140, closed)).toBe(667 - 64 - 300 - 12);
    expect(slot(300, 200, closed)).toBe(667 - 64 - 300 - 12);
    // The keyboard lifts the stack by 336 less the 34pt padding it covers.
    expect(slot(0, 140, open)).toBe(667 - 64 - 302 - 12);
    // A stack below taller than the room keeps its height; only the cards give way.
    expect(slot(300, 400, closed)).toBe(400);
  });
});
