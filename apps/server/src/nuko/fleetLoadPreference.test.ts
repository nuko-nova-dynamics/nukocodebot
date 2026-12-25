import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  computeLoadPerCpu15m,
  fleetPreferenceTier,
  isLightWorkOnlyMachine,
  isMachineOverloaded,
  pickWorkerMachine,
  rankWorkerMachines,
  WORKER_LOAD_PER_CPU_THRESHOLD,
  type FleetHostOrder,
  type MachineLoadSummary,
  type WorkerMachineCandidate,
} from "./fleetLoadPreference.ts";

const ORDER: FleetHostOrder = {
  preferred: ["build-box", "spare-box"],
  last: ["home-server"],
  lightOnly: ["model-box"],
};

const calmMachine = (overrides?: Partial<MachineLoadSummary>): MachineLoadSummary => ({
  pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
  cpuCount: 8,
  cpuUsedPercent: 18,
  loadAverage15m: 1.6,
  loadPerCpu15m: 0.2,
  memoryAvailableGb: 24,
  ...overrides,
});

const candidate = (
  id: string,
  label: string,
  machine?: MachineLoadSummary,
  options?: { readonly reachable?: boolean; readonly writable?: boolean },
): WorkerMachineCandidate => ({
  environmentId: EnvironmentId.make(id),
  label,
  reachable: options?.reachable ?? true,
  writable: options?.writable ?? true,
  ...(machine === undefined ? {} : { machine }),
});

describe("fleetLoadPreference", () => {
  it("detects overloaded hosts via 15m load per CPU, host pressure, or CPU saturation", () => {
    assert.equal(computeLoadPerCpu15m(8.0, 8), 1.0);
    assert.equal(computeLoadPerCpu15m(null, 8), null);
    assert.equal(computeLoadPerCpu15m(2.0, 0), null);

    assert.isFalse(isMachineOverloaded(calmMachine({ loadAverage15m: 7.2, loadPerCpu15m: 0.9 })));
    assert.isTrue(
      isMachineOverloaded(
        calmMachine({ loadAverage15m: 8.0, loadPerCpu15m: WORKER_LOAD_PER_CPU_THRESHOLD }),
      ),
    );
    assert.isTrue(
      isMachineOverloaded(
        calmMachine({
          pressure: { memory: "none", cpu: "elevated", io: "none", disk: "none" },
          loadAverage15m: 1.0,
          loadPerCpu15m: 0.13,
        }),
      ),
    );
    assert.isTrue(isMachineOverloaded(calmMachine({ cpuUsedPercent: 92 })));
    assert.isTrue(
      isMachineOverloaded(
        calmMachine({
          pressure: { memory: "none", cpu: "none", io: "none", disk: "severe" },
        }),
      ),
    );
    assert.isFalse(
      isMachineOverloaded(
        calmMachine({
          pressure: { memory: "none", cpu: "none", io: "none", disk: "elevated" },
        }),
      ),
    );

    // Quota-limited Linux: host-wide load 4 on a 64-CPU host with a 2-CPU server quota is calm (0.06).
    assert.isFalse(
      isMachineOverloaded(
        calmMachine({ cpuCount: 2, loadAverage15m: 4.0, loadPerCpu15m: 0.06, cpuUsedPercent: 20 }),
      ),
    );
  });

  it("prefers calm machines in fleet order and excludes model-box from heavy work", () => {
    const hosts = [
      candidate("env-home-server", "home-server", calmMachine({ loadPerCpu15m: 0.1 })),
      candidate("env-model-box", "model-box", calmMachine({ loadPerCpu15m: 0.15 })),
      candidate("env-spare-box", "spare-box", calmMachine({ loadPerCpu15m: 0.3 })),
      candidate("env-build-box", "build-box", calmMachine({ loadPerCpu15m: 0.4 })),
    ];

    assert.isTrue(isLightWorkOnlyMachine("model-box", ORDER));
    assert.isFalse(isLightWorkOnlyMachine("build-box", ORDER));
    assert.deepEqual(
      rankWorkerMachines(hosts, { workWeight: "heavy", hostOrder: ORDER }).map(
        (host) => host.label,
      ),
      ["build-box", "spare-box", "home-server"],
    );
    assert.equal(pickWorkerMachine(hosts, { hostOrder: ORDER })?.label, "build-box");

    // Heavy work never falls back to model-box even when build-box and spare-box are unavailable.
    assert.equal(
      pickWorkerMachine(
        [candidate("env-model-box", "model-box", calmMachine({ loadPerCpu15m: 0.05 }))],
        { hostOrder: ORDER },
      ),
      null,
    );

    // Explicit light work includes model-box ahead of home-server.
    assert.deepEqual(
      rankWorkerMachines(hosts, { workWeight: "light", hostOrder: ORDER }).map(
        (host) => host.label,
      ),
      ["build-box", "spare-box", "model-box", "home-server"],
    );
    assert.equal(fleetPreferenceTier("model-box", ORDER), 2);
    assert.equal(fleetPreferenceTier("home-server", ORDER), 3);
  });

  it("prefers confirmed calm hosts over timed-out/unmeasured hosts, and unmeasured over overloaded", () => {
    const hosts = [
      candidate("env-build-box", "build-box", undefined),
      candidate("env-spare-box", "spare-box", calmMachine({ loadPerCpu15m: 0.35 })),
      candidate("env-home-server", "home-server", calmMachine({ loadPerCpu15m: 1.4 })),
    ];

    const ranked = rankWorkerMachines(hosts, { hostOrder: ORDER });
    assert.deepEqual(
      ranked.map((host) => [host.label, host.loadState]),
      [
        ["spare-box", "calm"],
        ["build-box", "unknown"],
        ["home-server", "overloaded"],
      ],
    );
    assert.equal(pickWorkerMachine(hosts, { hostOrder: ORDER })?.label, "spare-box");
  });

  it("skips overloaded preferred hosts in favor of calmer machines under the load threshold", () => {
    const hosts = [
      candidate(
        "env-build-box",
        "build-box",
        calmMachine({ loadAverage15m: 12.0, loadPerCpu15m: 1.5, cpuUsedPercent: 85 }),
      ),
      candidate(
        "env-spare-box",
        "spare-box",
        calmMachine({ loadAverage15m: 2.4, loadPerCpu15m: 0.3, cpuUsedPercent: 25 }),
      ),
      candidate("env-home-server", "home-server", calmMachine({ loadPerCpu15m: 0.2 })),
    ];

    const ranked = rankWorkerMachines(hosts, { hostOrder: ORDER });
    assert.deepEqual(
      ranked.map((host) => [host.label, host.overloaded]),
      [
        ["spare-box", false],
        ["home-server", false],
        ["build-box", true],
      ],
    );
    assert.equal(
      pickWorkerMachine(hosts, { hostOrder: ORDER })?.environmentId,
      EnvironmentId.make("env-spare-box"),
    );
  });

  it("falls back to the least-loaded host when all reachable writable hosts are overloaded", () => {
    const hosts = [
      candidate("env-build-box", "build-box", calmMachine({ loadPerCpu15m: 2.2 })),
      candidate("env-spare-box", "spare-box", calmMachine({ loadPerCpu15m: 1.15 })),
      candidate("env-unreachable", "mac", calmMachine({ loadPerCpu15m: 0.1 }), {
        reachable: false,
      }),
      candidate("env-readonly", "laptop", calmMachine({ loadPerCpu15m: 0.1 }), {
        writable: false,
      }),
    ];

    const ranked = rankWorkerMachines(hosts, { hostOrder: ORDER });
    assert.deepEqual(
      ranked.map((host) => host.label),
      ["spare-box", "build-box"],
    );
    assert.equal(pickWorkerMachine(hosts, { hostOrder: ORDER })?.label, "spare-box");
  });

  it("ranks every host the same when no host order is configured", () => {
    const none: FleetHostOrder = { preferred: [], last: [], lightOnly: [] };
    const hosts = [
      candidate("env-a", "home-server", calmMachine({ loadPerCpu15m: 0.3 })),
      candidate("env-b", "model-box", calmMachine({ loadPerCpu15m: 0.2 })),
    ];

    assert.isFalse(isLightWorkOnlyMachine("model-box", none));
    assert.equal(fleetPreferenceTier("home-server", none), 0);
    assert.deepEqual(
      rankWorkerMachines(hosts, { hostOrder: none }).map((host) => host.label),
      ["model-box", "home-server"],
    );
  });

  it("matches configured hosts written the way the host label is shown", () => {
    const order: FleetHostOrder = {
      preferred: [],
      last: [],
      lightOnly: ["T3 Code · Model-Box"],
    };

    assert.isTrue(isLightWorkOnlyMachine("T3 Code · model-box", order));
    assert.isFalse(isLightWorkOnlyMachine("T3 Code · model-box-2", order));
  });
});
