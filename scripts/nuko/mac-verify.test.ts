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
  failureExcerpt,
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

describe("lastJson", () => {
  it("reads the object on the last line after shell startup output", () => {
    expect(lastJson<{ a: number }>('Welcome back\n{"a":1}\n')).toEqual({ a: 1 });
    expect(lastJson("not json")).toBeUndefined();
    expect(lastJson("3")).toBeUndefined();
  });
});

describe("failureExcerpt", () => {
  it("names each failed test and its error when the output ends in a long summary", () => {
    const output = [
      " \u001b[31mFAIL\u001b[39m   t3  src/nuko/script/sandbox.test.ts > NukoScript sandbox > returns a value",
      "AssertionError: expected 'Failed' to equal 'Returned'",
      "",
      " FAIL  src/web/a.browser.test.tsx > opens",
      " FAIL  src/web/b.browser.test.tsx > closes",
      "HookTimeoutError: Hook timed out in 15000ms.",
      " FAIL  src/web/broken.test.tsx [ src/web/broken.test.tsx ]",
      "Error: Failed to load url ./missing",
      ...Array.from({ length: 200 }, (_, index) => `react compiler coverage line ${index}`),
      "check:changed summary",
      "  FAIL  test (342 files)  1224.6s",
    ].join("\n");
    const excerpt = failureExcerpt(output, 10);
    expect(excerpt).toContain(
      "FAIL   t3  src/nuko/script/sandbox.test.ts > NukoScript sandbox > returns a value\n  AssertionError: expected 'Failed' to equal 'Returned'",
    );
    expect(excerpt).toContain(
      "FAIL  src/web/broken.test.tsx [ src/web/broken.test.tsx ]\n  Error: Failed to load url ./missing",
    );
    for (const test of ["a.browser.test.tsx > opens", "b.browser.test.tsx > closes"])
      expect(excerpt).toContain(`${test}\n  HookTimeoutError: Hook timed out in 15000ms.`);
    expect(excerpt).not.toContain("coverage line 189");
    expect(excerpt.endsWith("  FAIL  test (342 files)  1224.6s")).toBe(true);
  });

  it("masks credentials in the failures it lifts from earlier output", () => {
    const output = [
      " FAIL  src/a.test.ts > fetches",
      "Error: authorization: Bearer fixture-token rejected",
      " FAIL  src/b.test.ts > clones",
      `Error: cannot clone ${"x".repeat(254)} https://nuko:hunter2-secret@example.test/repo.git`,
      ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
    ].join("\n");
    const excerpt = failureExcerpt(output, 5);
    expect(excerpt).toContain("authorization: Bearer ***");
    expect(excerpt).not.toContain("fixture-token");
    expect(excerpt).not.toContain("hunter2");
  });

  it("masks credentials in lifted assertions across env assignments, fields, tokens and URLs", () => {
    const previous = process.env.NUKO_TEST_DEPLOY_TARGET;
    process.env.NUKO_TEST_DEPLOY_TARGET = "env-known-fixture-0123456789";
    try {
      const hex = "deadbeef".repeat(8);
      const base64 = Buffer.from("synthetic-secret-value-0123456789abcdef").toString("base64");
      const output = [
        " FAIL  src/nuko/script/sandbox.test.ts > NukoScript sandbox > returns a value",
        [
          "AssertionError: expected 'Failed' to equal 'Returned'",
          "OPENAI_API_KEY=sk-live-fixture1234567890",
          "password=plain-password-123456",
          '{"apiKey":"json-secret-123456","normal":"keep"}',
          "clientSecret: yaml-secret-123456",
          "upstream rejected sk-proj-fixture12345678 ghp_fixture1234567890",
          `and tokens ${hex} ${base64}`,
          "callback https://auth.example.test/oauth?code=oauth-code-123456&access_token=access-token-123456&state=keep",
          "known env-known-fixture-0123456789",
        ].join(" "),
        ...Array.from({ length: 20 }, (_, index) => `line ${index}`),
      ].join("\n");
      const excerpt = failureExcerpt(output, 5);
      for (const secret of [
        "sk-live-fixture1234567890",
        "plain-password-123456",
        "json-secret-123456",
        "yaml-secret-123456",
        "sk-proj-fixture12345678",
        "ghp_fixture1234567890",
        hex,
        base64,
        "oauth-code-123456",
        "access-token-123456",
        "env-known-fixture-0123456789",
      ])
        expect(excerpt).not.toContain(secret);
      expect(excerpt).toContain("OPENAI_API_KEY=***");
      expect(excerpt).toContain("password=***");
      expect(excerpt).toContain('{"apiKey":"***","normal":"keep"}');
      expect(excerpt).toContain("clientSecret: ***");
      expect(excerpt).toContain("code=***&access_token=***&state=keep");
      expect(excerpt).toContain(
        "FAIL  src/nuko/script/sandbox.test.ts > NukoScript sandbox > returns a value",
      );
      expect(excerpt).toContain("expected 'Failed' to equal 'Returned'");
      expect(excerpt).toContain("line 19");
    } finally {
      if (previous === undefined) delete process.env.NUKO_TEST_DEPLOY_TARGET;
      else process.env.NUKO_TEST_DEPLOY_TARGET = previous;
    }
  });

  it("keeps every failed test name when there are more than thirty", () => {
    const names = Array.from(
      { length: 31 },
      (_, index) => ` FAIL  src/file${index}.test.ts > suite > test ${index + 1}`,
    );
    const output = [
      ...names.flatMap((line, index) => [line, `Error: failure ${index + 1}`]),
      ...Array.from({ length: 100 }, (_, index) => `summary line ${index}`),
    ].join("\n");
    const excerpt = failureExcerpt(output, 5);
    expect(excerpt).toContain("31 failed tests:");
    for (let index = 1; index <= 31; index += 1) {
      expect(excerpt).toContain(`src/file${index - 1}.test.ts > suite > test ${index}`);
    }
    expect(excerpt).not.toContain("more");
  });

  it("is the plain tail when no test failed", () => {
    expect(failureExcerpt("a\nb\nc\n", 2)).toBe("b\nc");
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
