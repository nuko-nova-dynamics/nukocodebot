import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ServerUpdateOutcome, ServerUpdateTarget } from "../components/ServerUpdateAction";
import {
  collectServerUpdateTargets,
  type UpdateEverythingMachine,
  type UpdateEverythingRun,
} from "../components/sidebar/updateEverything.logic";
import {
  retryFailedUpdateRunServers,
  setUpdateEverythingRun,
  startDesktopUpdateLaunchNotice,
} from "../components/sidebar/updateEverythingRun";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";

const installed = "a".repeat(40);
const tip = "b".repeat(40);
const moved = "c".repeat(40);

const nukoConfig = (installedCommit: string, latestCommit?: string): ServerConfig =>
  ({
    environment: {
      serverVersion: "0.1.13",
      capabilities: {
        serverSelfUpdate: "boot-service",
        nukoUpdate: { installedCommit, ...(latestCommit === undefined ? {} : { latestCommit }) },
      },
    },
  }) as unknown as ServerConfig;

const nukoServer = (
  id: string,
  latestCommit: string | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  serverConfig: {
    environment: {
      environmentId: EnvironmentId.make(id),
      label: id,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.13",
      capabilities: {
        repositoryIdentity: true,
        serverSelfUpdate: "boot-service",
        nukoUpdate: { installedCommit: installed, ...(latestCommit ? { latestCommit } : {}) },
      },
    },
    settings: { continueThreadsAfterServerUpdate: false },
  },
  connected: true,
  hostedByThisApp: false,
  canMaintain: true,
  updateState: { status: "idle" },
  ...overrides,
});

describe("Nuko server updates", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("collects behind Nuko servers by commit across channels, skips offline/unchecked, omits current", () => {
    const res = collectServerUpdateTargets(
      [
        nukoServer("current", installed),
        nukoServer("behind", tip),
        nukoServer("offline", tip, { connected: false }),
        nukoServer("unchecked", undefined),
      ],
      "0.1.22-nightly.1",
    );
    expect(res.targets.map((t) => [t.environmentId, t.targetVersion])).toEqual([["behind", tip]]);
    expect(res.skipped).toEqual([
      { environmentId: "offline", label: "offline", reason: "not connected" },
      { environmentId: "unchecked", label: "unchecked", reason: "has not checked for updates yet" },
    ]);
  });

  it("retries failed Nuko updates: settles current, retargets behind, keeps unchecked failed", () => {
    const configs = new Map([
      [EnvironmentId.make("current"), nukoConfig(tip, tip)],
      [EnvironmentId.make("behind"), nukoConfig(installed, moved)],
      [EnvironmentId.make("unchecked"), nukoConfig(installed)],
    ]);
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockImplementation((id) => Atom.make(configs.get(id!) ?? null));
    setUpdateEverythingRun(() => ({
      localVersion: null,
      phase: "updating",
      restartAt: null,
      machines: [...configs.keys()].map((environmentId) => ({
        environmentId,
        label: environmentId,
        updatesProviders: false,
        server: {
          environmentId,
          serverLabel: environmentId,
          selfUpdate: "boot-service" as const,
          targetVersion: tip,
        },
        handedOffVersion: null,
        startedAt: 0,
        result: "failed" as const,
        failure: "Check for Nuko updates again before starting the update.",
        providerFailure: null,
      })),
    }));
    const update = vi.fn((_t: ServerUpdateTarget) => new Promise<ServerUpdateOutcome>(() => {}));
    retryFailedUpdateRunServers(update);

    let run: UpdateEverythingRun | null = null;
    setUpdateEverythingRun((current) => ((run = current), null));
    expect(update.mock.calls.map(([t]) => [t.environmentId, t.targetVersion])).toEqual([
      ["behind", moved],
    ]);
    expect(
      (run as UpdateEverythingRun | null)?.machines.map((m) => [m.environmentId, m.result]),
    ).toEqual([
      ["current", "done"],
      ["behind", null],
      ["unchecked", "failed"],
    ]);
  });

  it("settles handed-off relaunch notice only once the server runs the target commit", () => {
    const environmentId = EnvironmentId.make("handed-off");
    const config = Atom.make<ServerConfig | null>(nukoConfig(installed, tip));
    using _config = vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(config);
    const now = 1_800_000_000_000;
    vi.useFakeTimers({ now });
    const store = new Map([
      [
        "t3code:update-everything-result:v1",
        JSON.stringify({
          savedAt: now,
          localVersion: null,
          updatedServers: 0,
          updatedProviders: 0,
          failures: [],
          handedOff: [{ environmentId, label: "Nuko", targetVersion: tip, startedAt: now }],
        }),
      ],
    ]);
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        removeItem: (k: string) => store.delete(k),
      },
    });
    const stop = startDesktopUpdateLaunchNotice();
    const stateAtom = serverEnvironment.updateStateAtom(environmentId);
    const release = appAtomRegistry.mount(stateAtom);
    try {
      expect(appAtomRegistry.get(stateAtom)).toMatchObject({ status: "running" });
      appAtomRegistry.set(config, nukoConfig(installed));
      expect(appAtomRegistry.get(stateAtom)).toMatchObject({ status: "running" });
      appAtomRegistry.set(config, nukoConfig(tip, moved));
      expect(appAtomRegistry.get(stateAtom)).toEqual({ status: "idle" });
    } finally {
      release();
      stop();
      setUpdateEverythingRun(() => null);
    }
  });
});
