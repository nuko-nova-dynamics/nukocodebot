// @effect-diagnostics nodeBuiltinImport:off - Maintenance script tests use Node built-ins, as the scripts do.
import { describe, expect, it } from "vite-plus/test";

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { busyReason, lastJson, macLimits, macPassed, platformTests } from "./mac-verify.ts";
import { macSteps, type Probe, type Step } from "./mac-worker.ts";

const idle: Probe = {
  cores: 18,
  load: [2, 3, 4],
  idleSeconds: 3600,
  memoryPressure: 1,
  onAC: true,
  freeGB: 500,
  node: "24.23.0",
  running: null,
};
const limits = macLimits({});

describe("busyReason", () => {
  it("takes an idle Mac on power", () => {
    expect(busyReason(idle, limits)).toBeUndefined();
  });

  it("skips a Mac someone used recently", () => {
    expect(busyReason({ ...idle, idleSeconds: 120 }, limits)).toMatch(/used it 2 min ago/);
  });

  it("skips a Mac whose 5-minute load is above half its cores", () => {
    expect(busyReason({ ...idle, load: [20, 9.5, 8] }, limits)).toMatch(/load is 9.5 on 18 cores/);
    expect(busyReason({ ...idle, load: [20, 9, 8] }, limits)).toBeUndefined();
  });

  it("skips a Mac on battery, under memory pressure, or already running a catch-up", () => {
    expect(busyReason({ ...idle, onAC: false }, limits)).toBe("it is on battery");
    expect(busyReason({ ...idle, memoryPressure: 2 }, limits)).toMatch(/memory pressure/);
    expect(busyReason({ ...idle, running: "mac-1" }, limits)).toMatch(/mac-1/);
  });

  it("reads its limits from the service environment", () => {
    const strict = macLimits({ NUKO_MAC_MAX_LOAD: "0", NUKO_MAC_MIN_IDLE_MINUTES: "60" });
    expect(busyReason(idle, strict)).toMatch(/load is 3.0/);
    expect(() => macLimits({ NUKO_MAC_MAX_LOAD: "lots" })).toThrow(/NUKO_MAC_MAX_LOAD/);
  });
});

describe("macPassed", () => {
  const passed = (): Step[] => macSteps.map((name) => ({ name, status: "passed", seconds: 1 }));

  it("passes only when every step reported and passed", () => {
    expect(macPassed({ steps: passed() })).toBe(true);
  });

  it("does not pass a run with a failed, skipped or missing step", () => {
    const failed = passed();
    failed[4] = { ...failed[4]!, status: "failed" };
    expect(macPassed({ steps: failed })).toBe(false);
    const skipped = passed();
    skipped[6] = { ...skipped[6]!, status: "skipped" };
    expect(macPassed({ steps: skipped })).toBe(false);
    expect(macPassed({ steps: passed().slice(0, -1) })).toBe(false);
    expect(macPassed({ steps: [] })).toBe(false);
  });

  it("does not pass a run that could not start its checks", () => {
    expect(macPassed({ steps: passed(), setupError: "no clone" })).toBe(false);
  });
});

describe("lastJson", () => {
  it("reads the object on the last line after shell startup output", () => {
    expect(lastJson<{ a: number }>('Welcome back\n{"a":1}\n')).toEqual({ a: 1 });
    expect(lastJson("not json")).toBeUndefined();
    expect(lastJson("3")).toBeUndefined();
  });
});

describe("platformTests", () => {
  it("selects test files whose code reads the platform", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-platform-"));
    const files: Record<string, string> = {
      "skip.test.ts": 'describe.skipIf(process.platform === "darwin")("x", () => {});',
      "service.test.ts": 'if ((yield* HostProcess.Platform) !== "linux") return;',
      "compare.test.ts": 'if (os === "win32") return;',
      "plain.test.ts": 'expect(platformName).toBe("Linux desktop");',
    };
    for (const [name, text] of Object.entries(files))
      NodeFS.writeFileSync(NodePath.join(root, name), text);
    expect(platformTests(root, [...Object.keys(files), "missing.test.ts"])).toEqual([
      "compare.test.ts",
      "service.test.ts",
      "skip.test.ts",
    ]);
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
});
