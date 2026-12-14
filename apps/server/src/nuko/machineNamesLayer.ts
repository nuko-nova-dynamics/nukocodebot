import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isManagedBox } from "./boxes/registry.ts";
import {
  isWorkerBoxLabel,
  setLearnedBoxNames,
  setLearnedMachineNames,
  setSettingsMachineNames,
} from "./machineNames.ts";
import { nukoReadServiceAccountsNote } from "./serviceAccounts.ts";

const REFRESH_EVERY = Duration.minutes(5);

/** Reads the names from what this server stores; it asks no other machine. */
const refresh = Effect.gen(function* () {
  const descriptor = yield* (yield* ServerEnvironment).getDescriptor;
  const links = yield* (yield* PeerLinks).names.pipe(Effect.orElseSucceed(() => []));
  const isBox = (link: (typeof links)[number]) =>
    isManagedBox(link.environmentId) || isWorkerBoxLabel(link.label);
  const boxes = links.filter(isBox);
  const machines = links.filter((link) => !isBox(link));
  setLearnedMachineNames([descriptor.label, ...machines.map((link) => link.label)]);
  setLearnedBoxNames(boxes.map((link) => link.label));
});

const machineNamesLayer = Layer.effectDiscard(
  refresh.pipe(
    Effect.catchCause((cause) => Effect.logDebug("Nuko machine names were not read.", { cause })),
    Effect.andThen(Effect.sleep(REFRESH_EVERY)),
    Effect.forever,
    Effect.forkScoped,
  ),
);

/** Keeps the machine names current while the server runs. */
export const withMachineNames = <A, E, R>(routes: Layer.Layer<A, E, R>) =>
  Layer.merge(routes, machineNamesLayer);

/**
 * Follows `nukoKnownMachines`, and reads the shared service-accounts note once so memory scope
 * has its rows before any Bot reads the note.
 */
const settingsMachineNamesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const changes = yield* settings.subscribeChanges;
    setSettingsMachineNames(
      yield* settings.getSettings.pipe(
        Effect.map((loaded) => loaded.nukoKnownMachines),
        Effect.orElseSucceed(() => []),
      ),
    );
    yield* changes.pipe(
      Stream.runForEach((next) =>
        Effect.sync(() => setSettingsMachineNames(next.nukoKnownMachines)),
      ),
      Effect.forkScoped,
    );
    yield* nukoReadServiceAccountsNote().pipe(Effect.ignore);
  }),
);

/** The settings layer, with machine names following it from the moment settings load. */
export const withSettingsMachineNames = <A, E, R>(
  settings: Layer.Layer<A | ServerSettingsService, E, R>,
): Layer.Layer<A | ServerSettingsService, E, R> =>
  settingsMachineNamesLayer.pipe(Layer.provideMerge(settings));
