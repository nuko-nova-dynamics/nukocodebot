import { describe, expect, it } from "vite-plus/test";

import {
  busyReason,
  checkSteps,
  lastJson,
  macLimits,
  macPassed,
  macPlatform,
  macSteps,
} from "./mac-verify.ts";
import { rootDepsScript, rootNode, type Probe, type Step } from "./mac-worker.ts";

const idle: Probe = {
  cores: 18,
  load: [2, 3, 4],
  idleSeconds: 3600,
  memoryPressure: 1,
  onAC: true,
  freeGB: 500,
  node: "24.23.0",
  docker: true,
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

  it("skips a Mac without Docker Desktop", () => {
    expect(busyReason({ ...idle, docker: false }, limits)).toMatch(/Docker Desktop/);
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

describe("checkSteps", () => {
  const steps = checkSteps({
    node: "26.13.1",
    base: "b".repeat(40),
    rollback: "r".repeat(40),
    upstreamMain: "u".repeat(40),
    botsAndNuko: ["apps/server/src/nuko/a.test.ts"],
    umask: 0o077,
    timeoutSeconds: 7200,
  });

  it("builds one script per check, in the host's order", () => {
    expect(steps.map((step) => step.name)).toEqual([...macSteps]);
  });

  it("runs tests with CI's umask and gives check:changed the baseline's allowance", () => {
    const script = (name: string) => steps.find((step) => step.name === name)!.script;
    expect(script("Bot and Nuko tests")).toContain("umask 022");
    expect(script("Bot and Nuko tests")).toContain("apps/server/src/nuko/a.test.ts");
    expect(script("upstream baseline")).toContain("umask 077");
    expect(script("check:changed")).toContain("NUKO_VERIFIED_UPSTREAM_FAILURES=");
    expect(script("check:changed")).toContain(`vp run check:changed ${"b".repeat(40)}`);
    expect(script("build and database upgrade")).toContain(`rollback: "${"r".repeat(40)}"`);
    expect(script("upstream baseline")).toContain("/opt/nuko-host/scripts/nuko/test-baseline.ts");
  });

  it("fails the Bot and Nuko step when its file list cannot be built", () => {
    const script = steps.find((step) => step.name === "Bot and Nuko tests")!.script;
    expect(script).toContain("> /tmp/nuko-bots.txt || exit 1");
    expect(script).not.toContain("< <(");
  });
});

describe("macPlatform", () => {
  it("runs the fleet's x86-64 unless the service environment asks for arm64", () => {
    expect(macPlatform({})).toBe("linux/amd64");
    expect(macPlatform({ NUKO_MAC_PLATFORM: "linux/arm64" })).toBe("linux/arm64");
    expect(() => macPlatform({ NUKO_MAC_PLATFORM: "darwin" })).toThrow(/NUKO_MAC_PLATFORM/);
  });
});

describe("rootDepsScript", () => {
  const script = rootDepsScript("1.64.1");

  it("runs root's Playwright step only from root-owned paths, in an empty environment", () => {
    expect(script).toContain("/usr/bin/env -i PATH=/opt/nuko-root/node/bin:");
    expect(script).toContain("HOME=/root TMPDIR=/root/nuko-tmp");
    expect(script).toContain("npm_config_userconfig=/root/.npmrc");
    expect(script).toContain("/usr/bin/setpriv --bounding-set -net_admin --inh-caps -net_admin --");
    expect(script).toContain(
      `${rootNode}/bin/node ${rootNode}/lib/node_modules/npm/bin/npx-cli.js`,
    );
    expect(script).toContain("playwright@1.64.1 install-deps chromium");
    expect(script).toContain(">/root/nuko-deps.log");
    expect(script).not.toContain("/data/home");
    expect(script).not.toContain("/tmp/");
  });

  it("refuses a version that is not x.y.z", () => {
    expect(() => rootDepsScript("1.0.0; rm -rf /")).toThrow(/Unexpected Playwright version/);
  });
});
