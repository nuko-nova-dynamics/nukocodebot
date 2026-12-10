// @effect-diagnostics nodeBuiltinImport:off -- This machine's host name is one of its names.
import * as NodeOS from "node:os";

/**
 * Names that mean one of the owner's machines in memory text and run summaries. Nothing is built
 * in: this server's label and host name, its linked machines' labels, the `nukoKnownMachines`
 * setting, and `NUKO_KNOWN_MACHINES` (comma-separated) for any other name.
 */
const normalize = (name: string) => name.trim().toLowerCase().replace(/\s+/gu, " ");

const usable = (names: Iterable<string>) => {
  const out = new Set<string>();
  for (const name of names) {
    const clean = normalize(name);
    if (clean.length >= 2) out.add(clean);
  }
  return out;
};

export const configuredMachineNames = (env: Readonly<Record<string, string | undefined>>) =>
  usable((env.NUKO_KNOWN_MACHINES ?? "").split(","));

const hostNames = (hostname: string) => usable([hostname, hostname.split(".")[0] ?? ""]);

const safeHostname = () => {
  try {
    return NodeOS.hostname();
  } catch {
    return "";
  }
};

const fixed = new Set([...configuredMachineNames(process.env), ...hostNames(safeHostname())]);
let learned: ReadonlySet<string> = new Set();
let learnedBoxes: ReadonlySet<string> = new Set();
let fromSettings: ReadonlySet<string> = new Set();

/**
 * A worker box's link label, as Nuko and the fleet script name boxes (`nuko-box-…`,
 * `nuko-worker-…`). It catches boxes another machine made, which this server's registry
 * does not know.
 */
export const isWorkerBoxLabel = (label: string) => /^nuko-(?:box|worker)-/iu.test(label.trim());

/** Replaces the names learned at runtime (this server's label, linked machines' labels). */
export const setLearnedMachineNames = (names: Iterable<string>) => {
  learned = usable(names);
};

/** Replaces the labels of linked Nuko worker boxes, which memory scope knows as machines too. */
export const setLearnedBoxNames = (names: Iterable<string>) => {
  learnedBoxes = usable(names);
};

/** Replaces the names from the `nukoKnownMachines` setting. */
export const setSettingsMachineNames = (names: Iterable<string>) => {
  fromSettings = usable(names);
};

export const knownMachineNames = (): ReadonlySet<string> =>
  new Set([...fixed, ...learned, ...fromSettings, ...learnedBoxes]);

/** The owner's own machines, without worker boxes: a run moved to one is not a local fallback. */
export const ownMachineNames = (): ReadonlySet<string> =>
  new Set([...fixed, ...learned, ...fromSettings]);
