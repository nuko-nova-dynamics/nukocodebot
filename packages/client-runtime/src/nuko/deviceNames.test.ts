import { expect, it } from "vite-plus/test";

import { nukoDeviceNames } from "./deviceNames.ts";

it("names up to three devices and counts the rest", () => {
  expect(nukoDeviceNames(["iPhone", "Studio Mac"], "en")).toBe("iPhone and Studio Mac");
  expect(nukoDeviceNames(["iPhone", "Studio Mac", "iPad", "Laptop", "Tablet"], "en")).toBe(
    "iPhone, Studio Mac, iPad, and 2 more",
  );
});
