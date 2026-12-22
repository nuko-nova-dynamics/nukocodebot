import { expect, it } from "vite-plus/test";

import { nukoComposerSpace } from "./composerSpace";

it("keeps the whole composer clear when it is measured before its row reports a height", () => {
  expect(nukoComposerSpace({ overlayHeight: 94, rowHeight: 44, animatedRowHeight: 0 })).toBe(94);
});

it("follows the row while it grows and shrinks", () => {
  expect(nukoComposerSpace({ overlayHeight: 94, rowHeight: 44, animatedRowHeight: 118 })).toBe(168);
  expect(nukoComposerSpace({ overlayHeight: 168, rowHeight: 118, animatedRowHeight: 44 })).toBe(94);
});
