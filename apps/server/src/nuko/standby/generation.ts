import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { StandbyError } from "@t3tools/contracts/nuko/standby";
import { textGeneratorForSelection } from "@t3tools/contracts/settings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";

import type { ProviderInstallationGate } from "../../provider/ProviderInstallationGate.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { TextGenerators } from "../../textGeneration/TextGenerators.ts";
import { isStandbyError, standbyError } from "./peerCopy.ts";

export const chooseToolFreeModel = Effect.fn("Standby.chooseToolFreeModel")(function* (
  botModel: ModelSelection,
  machine: "home" | "standby",
) {
  const registry = yield* ProviderInstanceRegistry;
  const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
    Effect.mapError(() => standbyError("Could not read this machine’s text generation settings.")),
  );
  const configured = settings.textGenerationModelSelection;
  const configuredTextGenerator = textGeneratorForSelection(settings, configured.instanceId);
  if (configuredTextGenerator?.enabled) return { selection: configured, instance: undefined };
  if (configuredTextGenerator === undefined) {
    const instance = yield* registry.getInstance(configured.instanceId);
    if (instance?.enabled && instance.textGeneration.generateStandbySummary)
      return { selection: configured, instance };
  }
  const instance = yield* registry.getInstance(botModel.instanceId);
  if (instance?.enabled && instance.textGeneration.generateStandbySummary)
    return { selection: botModel, instance };
  return yield* standbyError(
    `Choose a text generation model in Settings on ${machine} that can run without tools.`,
  );
});

export function standbyTextGenerator(
  registry: ProviderInstanceRegistry["Service"],
  installationGate: ProviderInstallationGate["Service"],
  textGenerators: TextGenerators["Service"],
): NonNullable<ProviderTextGeneration["generateStandbySummary"]> {
  // The selected model must survive dispatch without the general-purpose fallback.
  return Effect.fn("TextGeneration.generateStandbySummary")(function* (input) {
    const { instanceId } = input.modelSelection;
    const runner = yield* textGenerators.runner(instanceId);
    if (runner) {
      return yield* TextGenerationOperations.fromRunner("TextGenerator", runner, {
        toolFree: true,
      }).generateStandbySummary!(input);
    }
    return yield* installationGate.execute(
      instanceId,
      Effect.gen(function* () {
        const instance = yield* registry.getInstance(instanceId);
        if (instance?.enabled && instance.textGeneration.generateStandbySummary)
          return yield* instance.textGeneration.generateStandbySummary(input);
        return yield* new TextGenerationError({
          operation: "generateStandbySummary",
          detail: "The selected model cannot run without tools.",
        });
      }),
    );
  });
}

const REASONING_OPTION_IDS = new Set(["effort", "reasoningEffort", "thought_level", "variant"]);
const DEFAULT_EFFORT_IDS = new Set(["default", "auto", "t3:default"]);
const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

const effortRank = (value: string): number | undefined => EFFORT_RANK[value];

const cheaperEffort = (
  descriptor: Extract<ProviderOptionDescriptor, { readonly type: "select" }>,
  selection: ModelSelection,
): ModelSelection => {
  const choices = descriptor.options
    .map(({ id }) => id)
    .filter((id) => !DEFAULT_EFFORT_IDS.has(id));
  if (choices.length === 0) return selection;
  const target = choices.includes("low")
    ? "low"
    : [...choices].sort((left, right) => {
        const leftRank = effortRank(left) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = effortRank(right) ?? Number.MAX_SAFE_INTEGER;
        return leftRank - rightRank;
      })[0]!;
  const current = selection.options?.find(
    (option) => option.id === descriptor.id || REASONING_OPTION_IDS.has(option.id),
  );
  const currentValue =
    typeof current?.value === "string"
      ? current.value
      : (descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id);
  const currentRank = currentValue === undefined ? undefined : effortRank(currentValue);
  const targetRank = effortRank(target) ?? Number.MAX_SAFE_INTEGER;
  if (currentRank !== undefined && currentRank <= targetRank) return selection;
  const options = (selection.options ?? []).filter(
    (option) => option.id !== descriptor.id && !REASONING_OPTION_IDS.has(option.id),
  );
  return { ...selection, options: [...options, { id: descriptor.id, value: target }] };
};

export const lowerSummaryEffort = Effect.fn("Standby.lowerSummaryEffort")(function* (
  selection: ModelSelection,
) {
  const registry = yield* ProviderInstanceRegistry;
  const instance = yield* registry.getInstance(selection.instanceId);
  if (!instance?.snapshot) return selection;
  const provider = yield* instance.snapshot.getSnapshot;
  const model = provider.models.find(
    ({ slug, aliases }) => slug === selection.model || aliases?.includes(selection.model),
  );
  const descriptor = model?.capabilities?.optionDescriptors?.find(
    (option) =>
      option.type === "select" &&
      (option.role === "reasoning" || REASONING_OPTION_IDS.has(option.id)),
  );
  if (descriptor?.type !== "select") return selection;
  return cheaperEffort(descriptor, selection);
});

export const unavailableToolFreeModel = () =>
  standbyError("Choose a text generation model that can run without tools.");

export const signInForStandby = () =>
  standbyError("Sign in to the selected text generation provider on this machine.");

export function generationFailure(
  error: StandbyError | TextGenerationError,
  output: "summary" | "reply",
) {
  if (isStandbyError(error)) return error;
  const detail = error.detail;
  // Provider output can echo credentials, so only fixed text leaves this boundary.
  if (
    /not logged in|please run \/login|rejected the API key|invalid api key|API Error: 401/i.test(
      detail,
    )
  )
    return signInForStandby();
  if (detail === "This Claude installation requires managed tools.")
    return standbyError(
      "Choose another text generation provider because Claude requires managed tools on this machine.",
    );
  if (detail === "The selected model cannot run without tools.") return unavailableToolFreeModel();
  if (/timed out/i.test(detail))
    return standbyError(`The model took too long to generate the ${output}.`);
  if (/unexpected output format|structured output|invalid JSON/i.test(detail))
    return standbyError(`The model returned the ${output} in an unreadable format.`);
  if (/not available on PATH/i.test(detail))
    return standbyError("Install the selected text generation provider on this machine.");
  if (/couldn't find that model or endpoint|API Error: 404/i.test(detail))
    return standbyError("Choose an available text generation model on this machine.");
  if (/is rate-limiting requests|API Error: 429/i.test(detail))
    return standbyError("The text generation provider is limiting requests on this machine.");
  return standbyError(
    `The text generation provider could not produce a ${output} on this machine.`,
  );
}

export function checkedOutput(text: string, output: "summary" | "reply", maxBytes: number) {
  const trimmed = text.trim();
  if (trimmed === "") return Effect.fail(standbyError(`The model returned an empty ${output}.`));
  if (Buffer.byteLength(trimmed, "utf8") > maxBytes)
    return Effect.fail(standbyError(`The model returned a ${output} that was too long.`));
  return Effect.succeed(trimmed);
}

export const logGenerationFailure = (error: StandbyError) =>
  Effect.logWarning("Standby generation failed", { reason: error.message });
