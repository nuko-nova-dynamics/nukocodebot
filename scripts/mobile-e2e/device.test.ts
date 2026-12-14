import { NUKO_APP_ID, NUKO_DEVELOPMENT_SCHEME } from "@t3tools/shared/nuko/identity";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { type Snapshot } from "./checks.ts";
import { Device, mobileE2eMetroArgs } from "./device.ts";
import { runJourney, type StepResult } from "./journey.ts";

const metro = "http://example.invalid:8081/?one=1&two=2";
const pair = "http://example.invalid:4773/pair?fixture=one%2Btwo&next=a%20b#fixture";
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["ios", "android"] as const)(
  "targets the installed development app throughout the %s E2E handoff",
  async (platform) => {
    const app = `${NUKO_APP_ID}.dev`;
    const agent = vi.spyOn(Device.prototype, "agent").mockResolvedValue({});
    const device = await Device.lease(
      { id: "fixture", platform, device: "inert-device", form: "tablet", appearance: "light" },
      {
        repoRoot: "/fixture-checkout",
        agentDevice: "/inert-launcher",
        agentDeviceUrl: "http://example.invalid",
        workspace: "/inert-workspace",
        env: {},
      },
      "fixture",
    );
    expect(agent.mock.calls[1]?.[0]).toEqual([
      "open",
      "--platform",
      platform,
      "--device",
      "inert-device",
      ...(platform === "android" ? ["--no-test-ime"] : []),
    ]);

    const home: Snapshot = {
      appBundleId: app,
      viewport: { width: 768, height: 1024 },
      nodes: [
        { index: 0, label: "Add environment", rect: { x: 16, y: 16, width: 128, height: 44 } },
        {
          index: 1,
          label: "Make remote coding feel local",
          rect: { x: 16, y: 64, width: 200, height: 44 },
        },
      ],
    };
    vi.spyOn(device, "waitFor").mockImplementation(async (ready) => {
      expect(ready(home)).toBe(true);
      return home;
    });
    vi.spyOn(device, "orient").mockResolvedValue(home);
    vi.spyOn(device, "screenshot").mockResolvedValue();
    const stop = new Error("offline fixture ends after first captured screen");
    vi.spyOn(device, "recorded").mockRejectedValue(stop);
    const steps: StepResult[] = [];

    vi.useFakeTimers();
    const flow = async () => {
      await device.launch(metro);
      await runJourney(device, "/fixture-output", async () => pair, steps);
    };
    const done = flow().catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await done).toBe(stop);

    const opens = agent.mock.calls.map(([args]) => args).filter(([command]) => command === "open");
    expect(opens).toHaveLength(3);
    const [, launchApp, launchUri, ...launchArgs] = opens[1]!;
    expect.soft(launchApp).toBe(app);
    const launch = new URL(launchUri!);
    expect
      .soft([launch.protocol, launch.host, launch.pathname])
      .toEqual([`${NUKO_DEVELOPMENT_SCHEME}:`, "expo-development-client", "/"]);
    expect(Object.fromEntries(launch.searchParams)).toEqual({
      url: metro,
      disableOnboarding: "1",
      disableFab: "1",
      disableAutoLaunch: "1",
    });
    expect(launchArgs).toEqual(platform === "android" ? ["--no-test-ime"] : []);
    expect(agent.mock.calls.filter(([[command]]) => command === "alert")).toHaveLength(
      platform === "ios" ? 2 : 0,
    );

    const [, pairApp, pairUri] = opens[2]!;
    expect.soft(pairApp).toBe(app);
    const pairing = new URL(pairUri!);
    expect
      .soft([pairing.protocol, pairing.host, pairing.pathname])
      .toEqual([`${NUKO_DEVELOPMENT_SCHEME}:`, "connections", "/new"]);
    expect(Object.fromEntries(pairing.searchParams)).toEqual({
      pairingUrl: pair,
      autoConnect: "1",
    });
    expect.soft(steps[0]?.checks.find(({ name }) => name === "app in front")?.pass).toBe(true);
  },
);

it("starts Expo Metro with Nuko development routing and preserves the port", () => {
  expect(mobileE2eMetroArgs(12345)).toEqual([
    "exec",
    "expo",
    "start",
    "--dev-client",
    "--scheme",
    NUKO_DEVELOPMENT_SCHEME,
    "--lan",
    "--port",
    "12345",
  ]);
});
