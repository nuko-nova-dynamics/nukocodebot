import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";

import type { ProviderInstallationGate } from "../../provider/ProviderInstallationGate.ts";
import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import type { TextGenerators } from "../../textGeneration/TextGenerators.ts";

/**
 * The day review's model call on exactly the selected model: a text generator (a model API with
 * no tools) or a provider instance whose runner gives the model no side-effecting tools. There is
 * no general-purpose fallback here; the day review retries on the routine's own fallback model.
 */
export function dayReviewTextGenerator(
  registry: ProviderInstanceRegistry["Service"],
  installationGate: ProviderInstallationGate["Service"],
  textGenerators: TextGenerators["Service"],
): NonNullable<ProviderTextGeneration["generateDayReview"]> {
  return Effect.fn("TextGeneration.generateDayReview")(function* (input) {
    const { instanceId } = input.modelSelection;
    const runner = yield* textGenerators.runner(instanceId);
    if (runner) {
      return yield* TextGenerationOperations.fromRunner("TextGenerator", runner, {
        toolFree: true,
      }).generateDayReview!(input);
    }
    return yield* installationGate.execute(
      instanceId,
      Effect.gen(function* () {
        const instance = yield* registry.getInstance(instanceId);
        if (instance === undefined || !instance.enabled) {
          return yield* new TextGenerationError({
            operation: "generateDayReview",
            detail: `The provider instance '${instanceId}' is not available on this machine.`,
          });
        }
        if (instance.textGeneration.generateDayReview === undefined) {
          return yield* new TextGenerationError({
            operation: "generateDayReview",
            detail: "The selected model cannot run without tools.",
          });
        }
        return yield* instance.textGeneration.generateDayReview(input);
      }),
    );
  });
}

export const canGenerateDayReview = Effect.fn("TextGeneration.canGenerateDayReview")(function* (
  registry: ProviderInstanceRegistry["Service"],
  textGenerators: TextGenerators["Service"],
  instanceId: ProviderInstanceId,
) {
  if ((yield* textGenerators.runner(instanceId)) !== undefined) return true;
  const instance = yield* registry.getInstance(instanceId);
  return (
    instance !== undefined &&
    instance.enabled &&
    instance.textGeneration.generateDayReview !== undefined
  );
});
