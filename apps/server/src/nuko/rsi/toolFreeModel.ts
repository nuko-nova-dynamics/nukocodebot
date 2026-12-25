import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoProviderTrouble } from "@t3tools/contracts/nuko/backupModel";
import type { DayReviewGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { TextGenerators } from "../../textGeneration/TextGenerators.ts";
import { canGenerateDayReview } from "../dayReview/generation.ts";

export const isClaude = (driver: string, model: string) =>
  driver === "claudeAgent" || /claude|anthropic/iu.test(model);

export const makeToolFreeModel = Effect.fn("NukoRsi.toolFreeModel")(function* () {
  const generation = yield* Effect.serviceOption(TextGeneration);
  const providers = yield* Effect.serviceOption(ProviderRegistry);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const instances = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const textGenerators = yield* Effect.serviceOption(TextGenerators);
  if (
    Option.isNone(generation) ||
    generation.value.generateDayReview === undefined ||
    Option.isNone(providers) ||
    Option.isNone(instances) ||
    Option.isNone(textGenerators) ||
    Option.isNone(fs)
  ) {
    return undefined;
  }
  const generate = generation.value.generateDayReview;
  return {
    providers: providers.value.getProviders,
    usable: Effect.fn("NukoRsi.usableModels")(function* (
      selections: ReadonlyArray<ModelSelection>,
    ) {
      const list = yield* providers.value.getProviders;
      return yield* Effect.filter(selections, (selection) => {
        const provider = list.find((entry) => entry.instanceId === selection.instanceId);
        return provider === undefined ||
          isClaude(provider.driver, selection.model) ||
          nukoProviderTrouble(provider, selection.model) !== null
          ? Effect.succeed(false)
          : canGenerateDayReview(instances.value, textGenerators.value, selection.instanceId);
      });
    }),
    generate: (input: Omit<DayReviewGenerationInput, "cwd">) =>
      fs.value.makeTempDirectoryScoped({ prefix: "nuko-rsi-" }).pipe(
        Effect.mapError(
          (error) =>
            new TextGenerationError({
              operation: "generateDayReview",
              detail: `Could not make the model's empty folder: ${error.message}`,
            }),
        ),
        Effect.flatMap((cwd) => generate({ cwd, ...input })),
        Effect.scoped,
      ),
  };
});
export type ToolFreeModel = NonNullable<Effect.Success<ReturnType<typeof makeToolFreeModel>>>;
