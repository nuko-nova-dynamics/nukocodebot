import type { EnvironmentId, HostPressureLevel } from "@t3tools/contracts";

/**
 * 15-minute load average per CPU core at or above which a host is treated as overloaded
 * for launching new worker threads.
 */
export const WORKER_LOAD_PER_CPU_THRESHOLD = 1.0;

/** Instantaneous CPU utilization percentage at or above which a host is treated as overloaded. */
const WORKER_CPU_USED_PERCENT_THRESHOLD = 90;

export type WorkerWorkWeight = "heavy" | "light";

export interface MachineLoadSummary {
  readonly pressure: {
    readonly memory: HostPressureLevel;
    readonly cpu: HostPressureLevel;
    readonly io: HostPressureLevel;
    readonly disk: HostPressureLevel;
  };
  readonly cpuCount: number;
  readonly cpuUsedPercent: number | null;
  readonly loadAverage15m?: number | null | undefined;
  readonly loadPerCpu15m?: number | null | undefined;
  readonly memoryAvailableGb: number;
  readonly overloaded?: boolean | undefined;
}

export interface WorkerMachineCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reachable: boolean;
  readonly writable: boolean;
  readonly machine?: MachineLoadSummary | undefined;
}

export type MachineLoadState = "calm" | "unknown" | "overloaded";

export interface RankedWorkerMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly loadState: MachineLoadState;
  readonly overloaded: boolean;
  readonly tier: number;
  readonly loadPerCpu15m: number | null;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number | null;
}

const LOAD_STATE_RANK: Record<MachineLoadState, number> = {
  calm: 0,
  unknown: 1,
  overloaded: 2,
};

export const computeLoadPerCpu15m = (
  loadAverage15m: number | null | undefined,
  cpuCount: number,
): number | null => {
  if (
    loadAverage15m === null ||
    loadAverage15m === undefined ||
    !Number.isFinite(loadAverage15m) ||
    loadAverage15m < 0 ||
    !Number.isFinite(cpuCount) ||
    cpuCount <= 0
  ) {
    return null;
  }
  return Math.round((loadAverage15m / cpuCount) * 100) / 100;
};

/**
 * Whether a machine should be avoided for new worker launches when a calmer host is available.
 * Checks host pressure (CPU, memory, I/O), 15-minute load per CPU against the load threshold,
 * and sustained CPU utilization.
 */
export const isMachineOverloaded = (
  machine: MachineLoadSummary | undefined,
  loadPerCpuThreshold = WORKER_LOAD_PER_CPU_THRESHOLD,
): boolean => {
  if (machine === undefined) return false;
  if (
    machine.pressure.cpu !== "none" ||
    machine.pressure.memory !== "none" ||
    machine.pressure.io !== "none" ||
    machine.pressure.disk === "severe"
  ) {
    return true;
  }
  const loadPerCpu =
    machine.loadPerCpu15m !== undefined
      ? machine.loadPerCpu15m
      : computeLoadPerCpu15m(machine.loadAverage15m, machine.cpuCount);
  if (loadPerCpu !== null && loadPerCpu >= loadPerCpuThreshold) {
    return true;
  }
  if (
    machine.cpuUsedPercent !== null &&
    machine.cpuUsedPercent >= WORKER_CPU_USED_PERCENT_THRESHOLD
  ) {
    return true;
  }
  return false;
};

const normalizeMachineLabel = (label: string): string =>
  label
    .trim()
    .toLowerCase()
    .replace(/^t3\s+code\s*[·:-]\s*/u, "")
    .trim();

/**
 * Which hosts launches prefer, which they try last, and which take light work only. Each is a
 * comma-separated list of machine labels, set per install in the server's environment
 * (`NUKO_WORKER_HOSTS_PREFERRED`, in order of preference; `NUKO_WORKER_HOSTS_LAST`;
 * `NUKO_WORKER_HOSTS_LIGHT_ONLY`). Unset, every host ranks the same.
 */
export interface FleetHostOrder {
  readonly preferred: ReadonlyArray<string>;
  readonly last: ReadonlyArray<string>;
  readonly lightOnly: ReadonlyArray<string>;
}

const hostList = (value: string | undefined): ReadonlyArray<string> =>
  (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

export const FLEET_HOST_ORDER: FleetHostOrder = {
  preferred: hostList(process.env.NUKO_WORKER_HOSTS_PREFERRED),
  last: hostList(process.env.NUKO_WORKER_HOSTS_LAST),
  lightOnly: hostList(process.env.NUKO_WORKER_HOSTS_LIGHT_ONLY),
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const labelNames = (label: string, name: string): boolean =>
  new RegExp(
    String.raw`(?:^|[^a-z0-9])${escapeRegExp(normalizeMachineLabel(name))}(?:$|[^a-z0-9])`,
    "u",
  ).test(normalizeMachineLabel(label));

/** Hosts reserved for light work only (excluded from automatic heavy worker recommendations). */
export const isLightWorkOnlyMachine = (
  label: string,
  order: FleetHostOrder = FLEET_HOST_ORDER,
): boolean => order.lightOnly.some((name) => labelNames(label, name));

/**
 * Lower tier wins: each preferred host in order (0, 1, ...), then every other host, then the
 * hosts listed last.
 */
export const fleetPreferenceTier = (
  label: string,
  order: FleetHostOrder = FLEET_HOST_ORDER,
): number => {
  const preferred = order.preferred.findIndex((name) => labelNames(label, name));
  if (preferred !== -1) return preferred;
  if (order.last.some((name) => labelNames(label, name))) return order.preferred.length + 1;
  return order.preferred.length;
};

/**
 * Ranks reachable, writable worker hosts so launches prefer confirmed calm machines under the
 * load threshold in fleet order (`FleetHostOrder`), ahead of unmeasured hosts and overloaded hosts.
 * Heavy work excludes light-work-only hosts.
 */
export const rankWorkerMachines = (
  candidates: ReadonlyArray<WorkerMachineCandidate>,
  options?: {
    readonly workWeight?: WorkerWorkWeight | undefined;
    readonly loadPerCpuThreshold?: number | undefined;
    readonly hostOrder?: FleetHostOrder | undefined;
  },
): ReadonlyArray<RankedWorkerMachine> => {
  const workWeight = options?.workWeight ?? "heavy";
  const hostOrder = options?.hostOrder ?? FLEET_HOST_ORDER;
  const threshold = options?.loadPerCpuThreshold ?? WORKER_LOAD_PER_CPU_THRESHOLD;
  return candidates
    .filter(
      (candidate) =>
        candidate.reachable &&
        candidate.writable &&
        (workWeight === "light" || !isLightWorkOnlyMachine(candidate.label, hostOrder)),
    )
    .map((candidate): RankedWorkerMachine => {
      const loadPerCpu15m =
        candidate.machine === undefined
          ? null
          : candidate.machine.loadPerCpu15m !== undefined
            ? candidate.machine.loadPerCpu15m
            : computeLoadPerCpu15m(candidate.machine.loadAverage15m, candidate.machine.cpuCount);
      const overloaded = isMachineOverloaded(candidate.machine, threshold);
      const loadState: MachineLoadState =
        candidate.machine === undefined ? "unknown" : overloaded ? "overloaded" : "calm";
      return {
        environmentId: candidate.environmentId,
        label: candidate.label,
        loadState,
        overloaded,
        tier: fleetPreferenceTier(candidate.label, hostOrder),
        loadPerCpu15m,
        cpuUsedPercent: candidate.machine?.cpuUsedPercent ?? null,
        memoryAvailableGb: candidate.machine?.memoryAvailableGb ?? null,
      };
    })
    .toSorted((left, right) => {
      if (left.loadState !== right.loadState) {
        return LOAD_STATE_RANK[left.loadState] - LOAD_STATE_RANK[right.loadState];
      }
      if (left.loadState !== "overloaded" && left.tier !== right.tier) {
        return left.tier - right.tier;
      }
      const leftLoad = left.loadPerCpu15m ?? Number.POSITIVE_INFINITY;
      const rightLoad = right.loadPerCpu15m ?? Number.POSITIVE_INFINITY;
      if (leftLoad !== rightLoad) return leftLoad - rightLoad;
      const leftCpu = left.cpuUsedPercent ?? Number.POSITIVE_INFINITY;
      const rightCpu = right.cpuUsedPercent ?? Number.POSITIVE_INFINITY;
      if (leftCpu !== rightCpu) return leftCpu - rightCpu;
      const leftMem = left.memoryAvailableGb ?? -1;
      const rightMem = right.memoryAvailableGb ?? -1;
      if (leftMem !== rightMem) return rightMem - leftMem;
      if (left.tier !== right.tier) return left.tier - right.tier;
      return left.label.localeCompare(right.label);
    });
};

export const pickWorkerMachine = (
  candidates: ReadonlyArray<WorkerMachineCandidate>,
  options?: {
    readonly workWeight?: WorkerWorkWeight | undefined;
    readonly loadPerCpuThreshold?: number | undefined;
    readonly hostOrder?: FleetHostOrder | undefined;
  },
): RankedWorkerMachine | null => rankWorkerMachines(candidates, options)[0] ?? null;
