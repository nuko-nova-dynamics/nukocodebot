import { NUKO_BOX_WS_METHODS } from "@t3tools/contracts/nuko/boxes";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "../state/runtime.ts";

/**
 * The instabox box behind a linked environment, asked of the environment that owns it: name,
 * size, state and cost so far. The server looks at its boxes every 5 minutes, and a running box's
 * cost grows by the minute, so the badge asks again every 30 seconds while it is shown.
 */
export function createBoxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    forEnvironment: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:boxes:for-environment",
      tag: NUKO_BOX_WS_METHODS.forEnvironment,
      staleTimeMs: 15_000,
      refreshIntervalMs: 30_000,
    }),
  };
}
