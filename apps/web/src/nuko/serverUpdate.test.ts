import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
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

function nukoConfig(installedCommit: string, latestCommit?: string): ServerConfig {
  return {
    environment: {
      serverVersion: "0.1.13",
      capabilities: {
        serverSelfUpdate: "boot-service",
        nukoUpdate: { installedCommit, ...(latestCommit === undefined ? {} : { latestCommit }) },
      },
    },
  } as unknown as ServerConfig;
}

function nukoServer(
  id: string,
  latestCommit: string | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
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
          nukoUpdate: {
            installedCommit: installed,
            ...(latestCommit === undefined ? {} : { latestCommit }),
          },
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

describe("update everything on Nuko servers", () => {
  it("leaves out a Nuko server on main's tip although its package version is older", () => {
    expect(collectServerUpdateTargets([nukoServer("current", installed)], "0.1.21")).toEqual({
      targets: [],
      skipped: [],
    });
  });

  it("sends a behind Nuko server its own latest commit, not the app's version", () => {
    const { targets } = collectServerUpdateTargets([nukoServer("behind", tip)], "0.1.21");
    expect(targets.map((target) => target.targetVersion)).toEqual([tip]);
  });

  it("lists a disconnected server as skipped and a current one nowhere", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        nukoServer("current", installed),
        nukoServer("behind", tip),
        nukoServer("offline", tip, { connected: false }),
        nukoServer("unchecked", undefined),
      ],
      "0.1.21",
    );
    expect(targets.map((target) => target.environmentId)).toEqual(["behind"]);
    expect(skipped).toEqual([
      { environmentId: "offline", label: "offline", reason: "not connected" },
      { environmentId: "unchecked", label: "unchecked", reason: "has not checked for updates yet" },
    ]);
  });

  it("updates a behind Nuko server whose package channel differs from the app's", () => {
    const { targets } = collectServerUpdateTargets([nukoServer("behind", tip)], "0.1.22-nightly.1");
    expect(targets.map((target) => target.targetVersion)).toEqual([tip]);
  });
});

describe("retrying a failed Nuko update", () => {
  it("settles a current server, retargets a behind one and leaves one with no known tip failed", () => {
    const configs = new Map([
      [EnvironmentId.make("current"), nukoConfig(tip, tip)],
      [EnvironmentId.make("behind"), nukoConfig(installed, moved)],
      [EnvironmentId.make("unchecked"), nukoConfig(installed)],
    ]);
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockImplementation((environmentId) => Atom.make(configs.get(environmentId!) ?? null));
    setUpdateEverythingRun(() => ({
      localVersion: null,
      phase: "servers",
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
    const update = vi.fn(
      (_target: ServerUpdateTarget) => new Promise<ServerUpdateOutcome>(() => {}),
    );

    retryFailedUpdateRunServers(update);

    let run: UpdateEverythingRun | null = null;
    setUpdateEverythingRun((current) => {
      run = current;
      return null;
    });
    expect(
      update.mock.calls.map(([target]) => [target.environmentId, target.targetVersion]),
    ).toEqual([["behind", moved]]);
    expect(
      (run as UpdateEverythingRun | null)?.machines.map(({ environmentId, result }) => [
        environmentId,
        result,
      ]),
    ).toEqual([
      ["current", "done"],
      ["behind", null],
      ["unchecked", "failed"],
    ]);
  });
});

describe("following a Nuko server after the app relaunched", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("settles only once the server runs the commit it was sent", () => {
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
        getItem: (key: string) => store.get(key) ?? null,
        removeItem: (key: string) => store.delete(key),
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
