import * as Effect from "effect/Effect";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { banksForBot } from "../memory/banks.ts";
import { configuredMemory } from "../memory/config.ts";
import { recallBanks } from "../memory/hindsight.ts";
import { standbyError } from "./peerCopy.ts";
import type { StandbySnapshot } from "./snapshot.ts";

export const checkStandbyReadiness = Effect.fn("StandbyCopy.checkReadiness")(function* (
  snapshot: StandbySnapshot,
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instances = yield* registry.listInstances;
  const model = snapshot.modelSelection.model;
  const candidates = instances.filter(
    (instance) => instance.driverKind === snapshot.providerDriver && instance.enabled,
  );
  const available = yield* Effect.forEach(candidates, (instance) => instance.snapshot.getSnapshot);
  if (
    !available.some(
      (provider) =>
        provider.installed &&
        provider.status !== "error" &&
        provider.status !== "disabled" &&
        provider.auth.status !== "unauthenticated" &&
        provider.models.some(({ slug, aliases }) => slug === model || aliases?.includes(model)),
    )
  )
    return yield* standbyError("Set up the bot's provider and model on the standby.");

  const config = configuredMemory;
  const expected = snapshot.banks;
  if (config === undefined || config.url.href !== expected.url) {
    return yield* standbyError("Point both machines at the same Hindsight memory service.");
  }
  const banks = banksForBot(config, snapshot.botThreadId);
  if (
    banks === undefined ||
    banks.own !== expected.own ||
    banks.shared !== expected.shared ||
    banks.archives.length !== expected.archives.length ||
    banks.archives.some((name) => !expected.archives.includes(name)) ||
    expected.chiefOwnBanks.some(
      ({ botThreadId, own }) => banksForBot(config, botThreadId)?.own !== own,
    )
  ) {
    return yield* standbyError("Configure the same Hindsight banks on both machines.");
  }

  const allBanks = [
    expected.own,
    expected.shared,
    ...expected.archives,
    ...expected.chiefOwnBanks.map(({ own }) => own),
  ];
  const checked = yield* recallBanks(config, allBanks, "Nuko standby connection check", 1, 3_000);
  if (checked.unavailableBanks.length > 0) {
    return yield* standbyError("The standby could not read the configured Hindsight banks.");
  }
});
