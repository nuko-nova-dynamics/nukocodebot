import * as NodeOS from "node:os";

import { afterEach, expect, it } from "@effect/vitest";

import { observationShowsExplicitFallback } from "./constitution/turnObservations.ts";
import {
  configuredMachineNames,
  isWorkerBoxLabel,
  knownMachineNames,
  setLearnedBoxNames,
  setLearnedMachineNames,
} from "./machineNames.ts";
import { extractMachineMentions } from "./memory/scope.ts";

afterEach(() => {
  setLearnedMachineNames([]);
  setLearnedBoxNames([]);
});

it("reads extra machine names from NUKO_KNOWN_MACHINES", () => {
  expect([...configuredMachineNames({ NUKO_KNOWN_MACHINES: " Studio ,Old  Laptop,, x" })]).toEqual([
    "studio",
    "old laptop",
  ]);
  expect(configuredMachineNames({}).size).toBe(0);
});

it("knows no machine name it was not given", () => {
  // This machine's own host name is always known; the test may run on one of these.
  const host = NodeOS.hostname().split(".")[0]!.toLowerCase();
  for (const name of ["home-server", "build-box", "model-box", "spare-box", "laptop", "old laptop"])
    if (name !== host) expect(knownMachineNames().has(name)).toBe(false);
  expect(knownMachineNames().has(host)).toBe(true);
  expect(extractMachineMentions("Deploy from studio.", [])).toEqual([]);
  expect(observationShowsExplicitFallback("The tests ran on studio instead.")).toBe(false);
});

it("recognises this server's and linked machines' labels", () => {
  setLearnedMachineNames(["Studio", "Old Laptop"]);
  expect(extractMachineMentions("Deploy from studio, not the old laptop.", [])).toEqual([
    "studio",
    "old laptop",
  ]);
  expect(observationShowsExplicitFallback("The tests ran on studio instead.")).toBe(true);
  expect(observationShowsExplicitFallback("We met on Monday instead.")).toBe(false);
});

it("finds a multi-word machine label in 'on <machine> instead'", () => {
  setLearnedMachineNames(["Build Studio"]);
  expect(observationShowsExplicitFallback("Tests ran on Build Studio instead.")).toBe(true);
  expect(observationShowsExplicitFallback("Tests ran on the build  studio instead.")).toBe(true);
  expect(observationShowsExplicitFallback("Tests ran on Studio instead.")).toBe(false);
});

it("keeps a worker box's label for memory scope but never calls a run on it a fallback", () => {
  setLearnedBoxNames(["nuko-box-example"]);
  expect(extractMachineMentions("Deploy from nuko-box-example.", [])).toEqual(["nuko-box-example"]);
  expect(observationShowsExplicitFallback("Tests passed on nuko-box-example instead")).toBe(false);
});

it("recognises worker boxes by label, including boxes another machine made", () => {
  expect(isWorkerBoxLabel("nuko-box-1210-0412-ab12")).toBe(true);
  expect(isWorkerBoxLabel("nuko-worker-neon-box")).toBe(true);
  expect(isWorkerBoxLabel("home-server")).toBe(false);
  expect(isWorkerBoxLabel("Build Studio")).toBe(false);
});
