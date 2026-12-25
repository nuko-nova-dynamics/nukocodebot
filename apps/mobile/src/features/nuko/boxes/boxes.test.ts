import type { NukoBoxSummary } from "@t3tools/contracts/nuko/boxes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNukoBoxMenuItems,
  firstBoxSummary,
  nukoBoxBadgeText,
  nukoBoxMenuSelection,
} from "./boxes";

const summary: NukoBoxSummary = {
  box: "nuko-w-1a2b",
  vcpus: 4,
  memMib: 8192,
  state: "running",
  costUsd: 0.1234,
  hourlyUsd: 0.0391,
  observedAt: 1,
};

describe("firstBoxSummary", () => {
  it("takes the owner that answers with a box, skipping waits, failures and nulls", () => {
    expect(
      firstBoxSummary([
        AsyncResult.initial(true),
        AsyncResult.success(null),
        AsyncResult.failure(new Error("unreachable") as never),
        AsyncResult.success(summary),
      ]),
    ).toBe(summary);
    expect(firstBoxSummary([AsyncResult.success(null)])).toBeNull();
  });
});

describe("nukoBoxBadgeText", () => {
  it("says name, size, state and cost, and the details web's tooltip says", () => {
    expect(nukoBoxBadgeText(summary)).toEqual({
      line: "nuko-w-1a2b · 4 vCPU · running · $0.12",
      details:
        "Runs on instabox box nuko-w-1a2b (4 vCPU, 8 GiB), running. Cost so far $0.12; now $0.04 an hour.",
    });
  });
});

describe("buildNukoBoxMenuItems", () => {
  it("offers nothing to a session that may not change the switch", () => {
    expect(buildNukoBoxMenuItems({ canSwitch: false, state: "on" })).toEqual([]);
  });

  it("checks the current choice, and neither while unset or unknown", () => {
    const checks = (state: "on" | "off" | "unset" | null) =>
      buildNukoBoxMenuItems({ canSwitch: true, state })[0]?.subactions?.map(
        (action) => action.state,
      );
    expect(checks("on")).toEqual(["on", "off"]);
    expect(checks("off")).toEqual(["off", "on"]);
    expect(checks("unset")).toEqual(["off", "off"]);
    expect(checks(null)).toEqual(["off", "off"]);
  });
});

describe("nukoBoxMenuSelection", () => {
  it("maps the two choices to the switch and ignores other items", () => {
    expect(nukoBoxMenuSelection("nuko-box:on")).toBe(true);
    expect(nukoBoxMenuSelection("nuko-box:off")).toBe(false);
    expect(nukoBoxMenuSelection("nuko-box:menu")).toBeNull();
    expect(nukoBoxMenuSelection("pin")).toBeNull();
  });
});
