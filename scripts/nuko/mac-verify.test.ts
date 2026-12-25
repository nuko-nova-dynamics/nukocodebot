// oxlint-disable effecttsgo/node-builtin-import -- Tests standalone maintenance tooling that runs with Node built-ins only.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
import {
  baseUserSetupScript,
  failureDetail,
  nodeArch,
  rootDepsScript,
  rootNode,
  rootNodeInstallScript,
  validateConfig,
  type Config,
  type Probe,
  type Step,
} from "./mac-worker.ts";
import { extractVitePlusPin, snapshotKey } from "./shard-tests.ts";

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

describe("failureDetail", () => {
  it("names each failed test with its error when the last lines show neither", () => {
    const log = [
      " \u001b[32m✓\u001b[39m src/fine.test.ts (3 tests) 12ms",
      "\u001b[31m⎯⎯⎯\u001b[39m\u001b[1m\u001b[41m Failed Tests 3 \u001b[49m\u001b[22m\u001b[31m⎯⎯⎯\u001b[39m",
      "",
      "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m src/merge.test.ts > merge > keeps both sides",
      "   ✓ a suite that runs beside it 24ms",
      "   Start at  10:40:59",
      "both sides must stay",
      " ❯ src/merge.test.ts:12:3",
      "\u001b[31m\u001b[2m⎯⎯⎯⎯[1/3]⎯\u001b[22m\u001b[39m",
      "",
      " FAIL   t3  src/a.test.tsx > one",
      " FAIL   t3  src/b.test.tsx > two",
      ...Array.from({ length: 50 }, (_, index) => `   ✓ a suite beside it ${index} 24ms`),
      "TypeError: same cause",
      "\u001b[31m\u001b[2m⎯⎯⎯⎯[2/3]⎯\u001b[22m\u001b[39m",
      ...Array.from({ length: 200 }, (_, index) => `coverage line ${index}`),
      "check:changed summary",
      "  FAIL  test (342 files)  1224.6s",
    ].join("\n");
    const lines = failureDetail("1", log).split("\n");
    expect(lines.slice(0, 7)).toEqual([
      "exit 1",
      "FAIL src/merge.test.ts > merge > keeps both sides",
      "  both sides must stay",
      "FAIL t3 src/a.test.tsx > one",
      "  TypeError: same cause",
      "FAIL t3 src/b.test.tsx > two",
      "  TypeError: same cause",
    ]);
    expect(lines).toHaveLength(7 + 60);
    expect(lines.at(-1)).toBe("  FAIL  test (342 files)  1224.6s");
  });

  it("masks a token before it cuts a long line", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const log = ` FAIL  src/a.test.ts > one\nError: ${"x".repeat(375)} ${token}${"y".repeat(9_000)}`;
    const detail = failureDetail("1", log);
    expect(detail).not.toContain("ghp_");
    expect(detail.length).toBeLessThan(1_000);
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
    base: "b".repeat(40),
    rollback: "r".repeat(40),
    upstreamMain: "u".repeat(40),
    botsAndNuko: ["apps/server/src/nuko/a.test.ts"],
    t3Tests: ["apps/server/src/b.test.ts"],
    nukoMain: "m".repeat(40),
    umask: 0o077,
    timeoutSeconds: 7200,
  });

  it("builds one script per check, in the host's order, reading NODE_VERSION from the environment", () => {
    expect(steps.map((step) => step.name)).toEqual([...macSteps]);
    for (const step of steps) {
      expect(step.script).toContain("/js_runtime/node/$NODE_VERSION/bin");
      expect(step.script).not.toContain("26.13.1");
    }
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

  it("runs the regression suite from this host's copy before the long checks, and never excuses a regression test", () => {
    const script = (name: string) => steps.find((step) => step.name === name)!.script;
    expect(macSteps.indexOf("regression suite")).toBeLessThan(
      macSteps.indexOf("upstream baseline"),
    );
    expect(script("regression suite")).toContain("/opt/nuko-host/scripts/nuko/regression-check.ts");
    expect(script("regression suite")).toContain(`nukoMain: "${"m".repeat(40)}"`);
    expect(script("t3 tests")).toContain("apps/server/src/b.test.ts");
    for (const name of ["Bot and Nuko tests", "t3 tests"])
      expect(script(name)).toContain("!/\\.regression\\.test\\.[cm]?[jt]sx?$/.test(file)");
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

describe("validateConfig", () => {
  const sha = "a".repeat(40);
  const valid: Config = {
    commit: sha,
    base: "b".repeat(40),
    rollback: "c".repeat(40),
    upstreamMain: "d".repeat(40),
    node: "26.13.1",
    vitePlus: "1.8.0",
    baseImage: "nuko-catch-up-base:1234abcd-amd64-r5",
    image: "nuko-catch-up:1234abcd-5678ef90-amd64-r5",
    imageFrom: "b".repeat(40),
    platform: "linux/amd64",
    selected: [],
    steps: [],
    tz: "America/New_York",
  };

  it("accepts a valid config including prerelease Vite+ pins and empty TZ", () => {
    expect(validateConfig(valid)).toEqual(valid);
    expect(validateConfig({ ...valid, vitePlus: "1.8.0-beta.1", rollback: null, tz: "" })).toEqual({
      ...valid,
      vitePlus: "1.8.0-beta.1",
      rollback: null,
      tz: "",
    });
  });

  it("refuses crafted Vite+ and Node pins, non-string JSON values, and unexpected fields", () => {
    for (const bad of ["$(id)", "1.8.0;id", "1.8.0 `id`", "1.8.0-..", '"1.8.0"', "not-a-version"])
      expect(() => validateConfig({ ...valid, vitePlus: bad })).toThrow(
        /Unexpected Vite\+ version/,
      );
    for (const bad of ["26.13.1;id", "$(id)", "26.13", "v26.13.1"])
      expect(() => validateConfig({ ...valid, node: bad })).toThrow(/Unexpected Node version/);
    expect(() => validateConfig({ ...valid, node: ["26.13.1"] as unknown as string })).toThrow(
      /Unexpected Node version/,
    );
    expect(() => validateConfig({ ...valid, vitePlus: ["1.8.0"] as unknown as string })).toThrow(
      /Unexpected Vite\+ version/,
    );
    expect(() => validateConfig({ ...valid, commit: "HEAD" })).toThrow(/Unexpected commit/);
    expect(() => validateConfig({ ...valid, platform: "linux/386" })).toThrow(
      /Unexpected platform/,
    );
    expect(() => validateConfig({ ...valid, baseImage: "ubuntu:24.04" })).toThrow(
      /Unexpected base image/,
    );
    expect(() => validateConfig({ ...valid, tz: "UTC;id" })).toThrow(/Unexpected timezone/);
  });
});

describe("rootNodeInstallScript and baseUserSetupScript", () => {
  it("downloads official Node with SHA-256 verification into rootNode without touching nuko", () => {
    expect(nodeArch("linux/amd64")).toBe("x64");
    expect(nodeArch("linux/arm64")).toBe("arm64");
    expect(() => nodeArch("darwin")).toThrow(/Unexpected platform/);
    expect(rootNodeInstallScript).toContain("https://nodejs.org/dist/v${NODE_VERSION}");
    expect(rootNodeInstallScript).toContain("SHASUMS256.txt");
    expect(rootNodeInstallScript).toContain("sha256sum -c expected.sha256");
    expect(rootNodeInstallScript).toContain("--no-same-owner");
    expect(rootNodeInstallScript).toContain("chown -R root:root /opt/nuko-root");
    expect(rootNodeInstallScript).toContain("chmod -R go-w /opt/nuko-root");
    expect(rootNodeInstallScript).not.toContain("/data/home");
    expect(rootNodeInstallScript).not.toContain("/tmp");
  });

  it("passes VP_VERSION and NODE_VERSION as environment data in baseUserSetupScript", () => {
    expect(baseUserSetupScript).toContain('VP_VERSION="$VP_VERSION" bash');
    expect(baseUserSetupScript).toContain('vp env install "$NODE_VERSION"');
  });
});

describe("snapshotKey pin validation", () => {
  const makeCheckout = (node: string, vitePlus: string) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pins-"));
    NodeFS.writeFileSync(
      NodePath.join(dir, "package.json"),
      JSON.stringify({ engines: { node }, packageManager: "pnpm@12.14.0" }),
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "pnpm-workspace.yaml"),
      `catalog:\n  vite-plus: ${vitePlus}\n`,
    );
    NodeFS.writeFileSync(NodePath.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    return dir;
  };

  it("accepts exact Node and plain or quoted semver Vite+ pins and refuses crafted ones", () => {
    for (const [yamlValue, expected] of [
      ["1.8.0", "1.8.0"],
      ['"1.8.0"', "1.8.0"],
      ["'1.8.0'", "1.8.0"],
      ['"\\x31.8.0"', "1.8.0"],
      ['"\\u0031.8.0"', "1.8.0"],
      ['"\\U00000031.8.0"', "1.8.0"],
      ['"1.8.0-beta.1" # pinned', "1.8.0-beta.1"],
      ["1.8.0-beta.1 # pinned", "1.8.0-beta.1"],
    ] as const) {
      expect(extractVitePlusPin(`catalog:\n  vite-plus: ${yamlValue}\n`)).toBe(expected);
      const good = makeCheckout("26.13.1", yamlValue);
      try {
        expect(snapshotKey(good)).toMatchObject({ node: "26.13.1", vitePlus: expected });
      } finally {
        NodeFS.rmSync(good, { recursive: true, force: true });
      }
    }
    for (const bad of [
      "$(id)",
      '"$(id)"',
      '"\\x24(id)"',
      "'$(id)'",
      "1.8.0;id",
      "1.8.0; echo pwned",
      '"catalog:"',
      "1.8.0-..",
    ]) {
      const dir = makeCheckout("26.13.1", bad);
      try {
        expect(() => snapshotKey(dir)).toThrow(/Unexpected vite-plus version/);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }
    const badNode = makeCheckout("26.13.1;id", "1.8.0");
    try {
      expect(() => snapshotKey(badNode)).toThrow(/Unexpected Node version/);
    } finally {
      NodeFS.rmSync(badNode, { recursive: true, force: true });
    }
  });
});
