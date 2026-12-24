import { expect, it } from "vite-plus/test";

import { facesBeside } from "./facesBeside";

it("shows as many faces beside the label as fit its half of the switch", () => {
  expect(facesBeside(179, 30)).toBe(3);
  expect(facesBeside(179, 80)).toBe(2);
  expect(facesBeside(179, 140)).toBe(1);
});
