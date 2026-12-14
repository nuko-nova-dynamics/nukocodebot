import { describe, expect, it } from "vite-plus/test";

import {
  deriveNukoComposerCardsMaxHeight,
  deriveNukoComposerSlotMaxHeight,
} from "./composerCardsLayout";

const iphone = {
  screenAreaHeight: 852,
  navigationHeaderHeight: 98,
  bottomInset: 0,
  keyboardOffset: 34,
  aboveHeight: 0,
};
const compact = {
  screenAreaHeight: 667,
  navigationHeaderHeight: 64,
  bottomInset: 0,
  keyboardOffset: 34,
};
const base = {
  screenAreaHeight: 500,
  navigationHeaderHeight: 0,
  bottomInset: 0,
  keyboardOffset: 0,
  aboveHeight: 0,
  keyboardHeight: 0,
  keyboardProgress: 0,
};
const closed = { keyboardHeight: 0, keyboardProgress: 0 };
const open = { keyboardHeight: 336, keyboardProgress: 1 };

describe("Room for the cards above the message box", () => {
  it.each([
    ["iPhone closed", { ...iphone, ...closed, belowHeight: 140 }, 754 * 0.4],
    [
      "iPhone keyboard half-way",
      { ...iphone, keyboardHeight: 168, keyboardProgress: 0.5, belowHeight: 140 },
      (754 - 168) * 0.4,
    ],
    ["iPhone keyboard open", { ...iphone, ...open, belowHeight: 140 }, (754 - 336) * 0.4],
    [
      "iPhone hardware keyboard bar",
      { ...iphone, keyboardHeight: 24, keyboardProgress: 1, belowHeight: 140 },
      (754 - 24) * 0.4,
    ],
    ["iPhone tall stack keyboard open", { ...iphone, ...open, belowHeight: 360 }, 80],
    ["growing/shrinking stack below", { ...base, belowHeight: 460 }, 28],
    ["exhausted room clamps to 0", { ...base, belowHeight: 512 }, 0],
    ["Android resized window", { ...base, screenAreaHeight: 420, belowHeight: 220 }, 420 * 0.4],
    ["reserved bottom inset", { ...base, bottomInset: 40, belowHeight: 300 }, 500 - 40 - 300 - 12],
    ["panels above closed", { ...compact, ...closed, aboveHeight: 300, belowHeight: 140 }, 151],
    ["panels above keyboard open", { ...compact, ...open, aboveHeight: 300, belowHeight: 140 }, 0],
  ] as const)("deriveNukoComposerCardsMaxHeight: %s", (_name, input, expected) => {
    expect(deriveNukoComposerCardsMaxHeight(input)).toBeCloseTo(expected);
  });

  it.each([
    [
      "leaves panels above room",
      { ...compact, ...closed, aboveHeight: 300, belowHeight: 140 },
      667 - 64 - 300 - 12,
    ],
    [
      "ignores stale belowHeight growth",
      { ...compact, ...closed, aboveHeight: 300, belowHeight: 200 },
      667 - 64 - 300 - 12,
    ],
    [
      "lifts stack with keyboard minus offset",
      { ...compact, ...open, aboveHeight: 0, belowHeight: 140 },
      667 - 64 - 302 - 12,
    ],
    [
      "never cuts stack taller than room",
      { ...compact, ...closed, aboveHeight: 300, belowHeight: 400 },
      400,
    ],
  ] as const)("deriveNukoComposerSlotMaxHeight: %s", (_name, input, expected) => {
    expect(deriveNukoComposerSlotMaxHeight(input)).toBe(expected);
  });
});
