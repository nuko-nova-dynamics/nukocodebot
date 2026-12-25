import {
  NUKO_BOX_WS_METHODS,
  type NukoBoxSwitch,
  type NukoBoxSwitchScope,
} from "@t3tools/contracts/nuko/boxes";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

/** The instabox switches of a machine: threads and projects whose new work runs on a box. */
export function createBoxSwitchEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:nuko:box-switches:list",
    tag: NUKO_BOX_WS_METHODS.switchesList,
    staleTimeMs: 10_000,
    refreshIntervalMs: 60_000,
  });
  return {
    list,
    set: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:box-switches:set",
      tag: NUKO_BOX_WS_METHODS.switchSet,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.scope, input.id]),
      },
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
  };
}

/** Whether the switch for `scope`/`id` is on, off, or unknown (no row: it follows its parent). */
export function boxSwitchState(
  switches: ReadonlyArray<NukoBoxSwitch> | undefined,
  scope: NukoBoxSwitchScope,
  id: string,
): "on" | "off" | "unset" {
  const row = switches?.find((entry) => entry.scope === scope && entry.id === id);
  return row === undefined ? "unset" : row.on ? "on" : "off";
}
