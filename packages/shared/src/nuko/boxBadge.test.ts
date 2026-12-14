import { describe, expect, it } from "vite-plus/test";

import { nukoBoxMemoryGib, nukoBoxUsd } from "./boxBadge.ts";

describe("nukoBoxUsd", () => {
  it("shows two decimals, and a floor for costs under a cent", () => {
    expect(nukoBoxUsd(0)).toBe("$0.00");
    expect(nukoBoxUsd(0.004)).toBe("<$0.01");
    expect(nukoBoxUsd(1.234)).toBe("$1.23");
  });
});

describe("nukoBoxMemoryGib", () => {
  it("rounds MiB to whole GiB", () => {
    expect(nukoBoxMemoryGib(8192)).toBe(8);
    expect(nukoBoxMemoryGib(15_800)).toBe(15);
  });
});
