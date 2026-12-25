import { NUKO_RSI_WS_METHODS } from "@t3tools/contracts/nuko/rsi";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

export function createMemoryCleanupEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    log: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:nuko:memory-cleanup:log",
      tag: NUKO_RSI_WS_METHODS.memoryCleanupLog,
      staleTimeMs: 15_000,
      refreshIntervalMs: 5 * 60_000,
    }),
    undo: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:memory-cleanup:undo",
      tag: NUKO_RSI_WS_METHODS.undoMemoryCleanup,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.entryId]),
      },
    }),
  };
}
