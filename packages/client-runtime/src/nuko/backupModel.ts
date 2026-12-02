import {
  type ModelSelection,
  type NukoChainConfig,
  type NukoProviderHealth,
  type NukoProviderTrouble,
  nukoIsBot,
  nukoProviderTrouble,
  nukoSwitchTarget,
  type OrchestrationV2Run,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** What a Bot's chat says about its model: it is on its backup, or its last turn needs a switch. */
export type NukoBackupNotice =
  | {
      readonly kind: "onBackup";
      readonly backup: ModelSelection;
      readonly main: ModelSelection;
      readonly reason: NukoProviderTrouble;
    }
  | {
      readonly kind: "switch";
      readonly failedRunId: RunId;
      readonly failed: ModelSelection;
      readonly trouble: NukoProviderTrouble;
      readonly target: ModelSelection;
      /** The failed run's own error, which the line explains. */
      readonly failureMessage: string;
    };

type FailureItems = Parameters<typeof latestRootProviderFailure>[1];

export function deriveNukoBackupNotice(input: {
  readonly thread:
    | {
        readonly botConfig?: NukoChainConfig | null | undefined;
        readonly lineage: { readonly parentThreadId: string | null };
        readonly modelSelection: ModelSelection;
        readonly projectId: ProjectId | null;
      }
    | null
    | undefined;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: FailureItems;
  readonly providers: ReadonlyArray<NukoProviderHealth>;
  /** The server's settings: a provider its project turned off is not offered. */
  readonly settings?: ServerSettings | null | undefined;
  /** The model the user last picked on a provider, preferred over its standard one. */
  readonly lastUsed?: (instanceId: string) => ModelSelection | null | undefined;
}): NukoBackupNotice | null {
  const { thread, settings } = input;
  const providers =
    settings == null || thread == null
      ? input.providers
      : input.providers.map((provider) =>
          provider.enabled &&
          !resolveProjectProviderInstanceEnabled(settings, thread.projectId, provider.instanceId)
            ? { ...provider, enabled: false }
            : provider,
        );
  // An empty list is one still loading; it says nothing about the provider.
  if (!nukoIsBot(thread) || providers.length === 0) return null;
  const run = latestExecutedRun(input.runs);
  const failure = latestRootProviderFailure(run, input.turnItems);
  if (run !== null && failure !== null && failure.class !== "usage_limit") {
    const trouble = nukoProviderTrouble(
      providers.find((provider) => provider.instanceId === run.modelSelection.instanceId),
      run.modelSelection.model,
      failure,
    );
    const target =
      trouble === null
        ? null
        : nukoSwitchTarget(providers, run.modelSelection, trouble, {
            backup: thread.botConfig.backupModel,
            // The project's default when it is usable there, else the environment's.
            userDefault:
              settings == null
                ? undefined
                : resolveProjectSettings(settings, thread.projectId).settings.defaultModelSelection,
            lastUsed: input.lastUsed,
          });
    if (trouble !== null && target !== null)
      return {
        kind: "switch",
        failedRunId: run.id,
        failed: run.modelSelection,
        trouble,
        target,
        failureMessage: failure.message,
      };
  }
  const { onBackup } = thread.botConfig;
  if (onBackup !== undefined && modelSelectionsEqual(thread.modelSelection, onBackup.backup))
    return {
      kind: "onBackup",
      backup: onBackup.backup,
      main: onBackup.main,
      reason: onBackup.reason,
    };
  return null;
}

type NamedProvider = Pick<ServerProvider, "instanceId" | "driver" | "displayName" | "models">;

const providerOf = (providers: ReadonlyArray<NamedProvider>, selection: ModelSelection) =>
  providers.find((provider) => provider.instanceId === selection.instanceId);

export const nukoProviderName = (
  providers: ReadonlyArray<NamedProvider>,
  selection: ModelSelection,
): string => {
  const provider = providerOf(providers, selection);
  return provider?.displayName ?? provider?.driver ?? selection.instanceId;
};

export const nukoModelName = (
  providers: ReadonlyArray<NamedProvider>,
  selection: ModelSelection,
): string => {
  const model = providerOf(providers, selection)?.models.find(
    (entry) => entry.slug === selection.model || entry.aliases?.includes(selection.model),
  );
  return model?.shortName ?? model?.name ?? selection.model;
};

/** Why the provider cannot answer, as one sentence naming it. */
export function nukoTroubleText(
  trouble: NukoProviderTrouble,
  names: { readonly provider: string; readonly model: string },
  resolve: MFunctionType = mFallback,
): string {
  switch (trouble) {
    case "signed_out":
      return resolve(msg("{provider} is signed out.", { provider: names.provider }));
    case "provider_down":
      return resolve(msg("{provider} is not answering.", { provider: names.provider }));
    case "model_removed":
      return resolve(
        msg("{provider} no longer offers {model}.", {
          provider: names.provider,
          model: names.model,
        }),
      );
  }
}

/** The line a Bot on its backup shows: which model answers, why, and that it goes back. */
export function nukoOnBackupText(
  notice: Extract<NukoBackupNotice, { kind: "onBackup" }>,
  providers: ReadonlyArray<NamedProvider>,
  resolve: MFunctionType = mFallback,
): string {
  const backup = nukoModelName(providers, notice.backup);
  const main = nukoModelName(providers, notice.main);
  const provider = nukoProviderName(providers, notice.main);
  switch (notice.reason) {
    case "signed_out":
      return resolve(
        msg("Answering on {backup}: {provider} is signed out. Back to {main} once it answers.", {
          backup,
          provider,
          main,
        }),
      );
    case "provider_down":
      return resolve(
        msg("Answering on {backup}: {provider} is not answering. Back to {main} once it answers.", {
          backup,
          provider,
          main,
        }),
      );
    case "model_removed":
      return resolve(
        msg("Answering on {backup}: {provider} no longer offers {main}.", {
          backup,
          provider,
          main,
        }),
      );
  }
}

/** The short line a Bot on its backup shows, which fits beside the composer at any width. */
export const nukoOnBackupTitle = (backup: string, resolve: MFunctionType = mFallback): string =>
  resolve(msg("Answering on {backup}", { backup, $context: "a Bot replies using this model" }));

/** Why a Bot is on its backup, and that it goes back when its main model can answer. */
export function nukoOnBackupReason(
  notice: Extract<NukoBackupNotice, { kind: "onBackup" }>,
  providers: ReadonlyArray<NamedProvider>,
  resolve: MFunctionType = mFallback,
): string {
  const main = nukoModelName(providers, notice.main);
  const why = nukoTroubleText(
    notice.reason,
    { provider: nukoProviderName(providers, notice.main), model: main },
    resolve,
  );
  return `${why} ${resolve(msg("Back to {main} once it answers.", { main }))}`;
}

export const nukoSwitchLabel = (model: string, resolve: MFunctionType = mFallback): string =>
  resolve(msg("Switch to {model}", { model, $context: "button: move a Bot to another model" }));
