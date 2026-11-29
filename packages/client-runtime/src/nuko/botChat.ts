import { NUKO_BOT_CHAT_WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

/**
 * The cards in a Bot's chat that wait on Julio, live, and his answers to them: Update or Not now
 * on a proposed change to its instructions, Undo on something it saved to memory, and Dismiss on
 * work it never reported.
 */
export function createBotChatEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:nuko:bot-chat:live",
      tag: NUKO_BOT_CHAT_WS_METHODS.subscribe,
    }),
    decideProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:decide-proposal",
      tag: NUKO_BOT_CHAT_WS_METHODS.decideProposal,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.proposalId]),
      },
    }),
    undoMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:undo-memory",
      tag: NUKO_BOT_CHAT_WS_METHODS.undoMemory,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.saveId]),
      },
    }),
    dismissOpenWork: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:nuko:bot-chat:dismiss-open-work",
      tag: NUKO_BOT_CHAT_WS_METHODS.dismissOpenWork,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.itemId]),
      },
    }),
  };
}
