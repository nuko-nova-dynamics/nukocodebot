import { nukoIsBot } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import { NukoBotToolsService } from "./tag.ts";

/**
 * Adds a Bot's generated skills folder to its session, as Claude's `--add-dir` does, so the skills
 * it picked from its projects load wherever it runs. Every other thread is unchanged.
 */
export const nukoLayerBotTools = Layer.effect(
  RuntimePolicy.RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicy.RuntimePolicyV2;
    // The server provides it; optional so the many runtime test layers need not.
    const tools = yield* Effect.serviceOption(NukoBotToolsService);
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("Nuko.resolveBotTools")(function* (input) {
        const policy = yield* base.resolve(input);
        if (Option.isNone(tools) || !nukoIsBot(input.thread, true)) return policy;
        const prepared = yield* tools.value.prepare(input.thread, input.modelSelection);
        if (prepared.skillsRoot === undefined) return policy;
        const workspace = policy.workspace ?? { folders: [], extraRoots: [] };
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...policy,
          workspace: {
            folders: workspace.folders,
            extraRoots: [...new Set([...workspace.extraRoots, prepared.skillsRoot])],
          },
        });
      }),
    });
  }),
);
