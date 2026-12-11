import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";

import {
  computeLoadPerCpu15m,
  fleetPreferenceTier,
  isLightWorkOnlyMachine,
  isMachineOverloaded,
  pickWorkerMachine,
  rankWorkerMachines,
  WORKER_LOAD_PER_CPU_THRESHOLD,
  type MachineLoadSummary,
  type WorkerMachineCandidate,
} from "./fleetLoadPreference.ts";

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

  it("prefers calm machines in fleet order and excludes vostro from heavy work", () => {
    const hosts = [
      candidate("env-hermes", "hermes-home", calmMachine({ loadPerCpu15m: 0.1 })),
      candidate("env-vostro", "vostro", calmMachine({ loadPerCpu15m: 0.15 })),
      candidate("env-hopper", "hopper", calmMachine({ loadPerCpu15m: 0.3 })),
      candidate("env-buypower", "buypower", calmMachine({ loadPerCpu15m: 0.4 })),
    ];

    assert.isTrue(isLightWorkOnlyMachine("vostro"));
    assert.isFalse(isLightWorkOnlyMachine("buypower"));
    assert.deepEqual(
      rankWorkerMachines(hosts, { workWeight: "heavy" }).map((host) => host.label),
      ["buypower", "hopper", "hermes-home"],
    );
    assert.equal(pickWorkerMachine(hosts)?.label, "buypower");

    // Heavy work never falls back to vostro even when buypower and hopper are unavailable.
    assert.equal(
      pickWorkerMachine([candidate("env-vostro", "vostro", calmMachine({ loadPerCpu15m: 0.05 }))]),
      null,
    );

    // Explicit light work includes vostro ahead of hermes-home.
    assert.deepEqual(
      rankWorkerMachines(hosts, { workWeight: "light" }).map((host) => host.label),
      ["buypower", "hopper", "vostro", "hermes-home"],
    );
    assert.equal(fleetPreferenceTier("vostro"), 2);
    assert.equal(fleetPreferenceTier("hermes-home"), 3);
  });

  it("prefers confirmed calm hosts over timed-out/unmeasured hosts, and unmeasured over overloaded", () => {
    const hosts = [
      candidate("env-buypower", "buypower", undefined),
      candidate("env-hopper", "hopper", calmMachine({ loadPerCpu15m: 0.35 })),
      candidate("env-hermes", "hermes-home", calmMachine({ loadPerCpu15m: 1.4 })),
    ];

    const ranked = rankWorkerMachines(hosts);
    assert.deepEqual(
      ranked.map((host) => [host.label, host.loadState]),
      [
        ["hopper", "calm"],
        ["buypower", "unknown"],
        ["hermes-home", "overloaded"],
      ],
    );
    assert.equal(pickWorkerMachine(hosts)?.label, "hopper");
  });

  it("skips overloaded preferred hosts in favor of calmer machines under the load threshold", () => {
    const hosts = [
      candidate(
        "env-buypower",
        "buypower",
        calmMachine({ loadAverage15m: 12.0, loadPerCpu15m: 1.5, cpuUsedPercent: 85 }),
      ),
      candidate(
        "env-hopper",
        "hopper",
        calmMachine({ loadAverage15m: 2.4, loadPerCpu15m: 0.3, cpuUsedPercent: 25 }),
      ),
      candidate("env-hermes", "hermes-home", calmMachine({ loadPerCpu15m: 0.2 })),
    ];

    const ranked = rankWorkerMachines(hosts);
    assert.deepEqual(
      ranked.map((host) => [host.label, host.overloaded]),
      [
        ["hopper", false],
        ["hermes-home", false],
        ["buypower", true],
      ],
    );
    assert.equal(pickWorkerMachine(hosts)?.environmentId, EnvironmentId.make("env-hopper"));
  });

  it("falls back to the least-loaded host when all reachable writable hosts are overloaded", () => {
    const hosts = [
      candidate("env-buypower", "buypower", calmMachine({ loadPerCpu15m: 2.2 })),
      candidate("env-hopper", "hopper", calmMachine({ loadPerCpu15m: 1.15 })),
      candidate("env-unreachable", "mac", calmMachine({ loadPerCpu15m: 0.1 }), {
        reachable: false,
      }),
      candidate("env-readonly", "oled", calmMachine({ loadPerCpu15m: 0.1 }), {
        writable: false,
      }),
    ];

    const ranked = rankWorkerMachines(hosts);
    assert.deepEqual(
      ranked.map((host) => host.label),
      ["hopper", "buypower"],
    );
    assert.equal(pickWorkerMachine(hosts)?.label, "hopper");
  });
});
