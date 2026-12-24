import * as Schema from "effect/Schema";

import { IsoDateTime } from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import type { ServerProvider } from "../server.ts";

/**
 * Why a Bot's model cannot answer: its provider is signed out, down or off on this machine, or the
 * provider no longer offers the model.
 */
export const NukoProviderTrouble = Schema.Literals([
  "signed_out",
  "provider_down",
  "model_removed",
]);
export type NukoProviderTrouble = typeof NukoProviderTrouble.Type;

/**
 * Only the server sets it: the Bot is answering on its backup model because `main` failed. The Bot
 * returns to `main` once that provider can answer again.
 */
export const NukoBotOnBackup = Schema.Struct({
  main: ModelSelection,
  /** The model it is answering on, kept apart from the setting so editing that keeps the way back. */
  backup: ModelSelection,
  reason: NukoProviderTrouble,
  since: IsoDateTime,
  /** Only the failure said the provider was down; the provider check never did. */
  unconfirmed: Schema.optional(Schema.Literal(true)),
});
export type NukoBotOnBackup = typeof NukoBotOnBackup.Type;

export const NukoOntoBackup = Schema.Struct({
  reason: NukoProviderTrouble,
  since: IsoDateTime,
  unconfirmed: Schema.optional(Schema.Literal(true)),
});
export type NukoOntoBackup = typeof NukoOntoBackup.Type;

export type NukoProviderHealth = Pick<
  ServerProvider,
  | "instanceId"
  | "enabled"
  | "installed"
  | "status"
  | "auth"
  | "availability"
  | "models"
  | "modelsIncomplete"
  | "modelsRetained"
  | "workspaceSnapshots"
  | "subProviders"
>;

const CODEX_HTTP_FAILURES = new Set([
  "httpConnectionFailed",
  "internalServerError",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
  "serverOverloaded",
]);

// Codex reports a stream it gave up retrying as code `other` with this message; its content
// filter shares the prefix and is not an outage.
const codexStreamGaveUp = (message: string | undefined) =>
  message !== undefined &&
  message.includes("stream disconnected before completion") &&
  !message.includes("content_filter");

const offersModel = (provider: NukoProviderHealth, model: string) =>
  // A project's own provider config can add models the machine list lacks.
  [provider.models, ...(provider.workspaceSnapshots ?? []).map((snapshot) => snapshot.models ?? [])]
    .flat()
    .some((offered) => offered.slug === model || offered.aliases?.includes(model));

/**
 * What keeps `model` from answering on `provider`, from the provider check and, after a failed
 * turn, the failure's class and code. Null when nothing says the provider is at fault. A missing provider
 * is one this machine no longer has.
 */
export function nukoProviderTrouble(
  provider: NukoProviderHealth | undefined,
  model: string,
  failure?: {
    readonly class: string;
    readonly code?: string | null;
    readonly message?: string;
  } | null,
): NukoProviderTrouble | null {
  if (provider === undefined) return "provider_down";
  if (provider.auth.status === "unauthenticated") return "signed_out";
  if (
    !provider.enabled ||
    !provider.installed ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.availability === "unavailable"
  )
    return "provider_down";
  // A partial or carried-over list cannot prove a model is gone.
  if (
    provider.models.length > 0 &&
    provider.modelsIncomplete !== true &&
    provider.modelsRetained !== true &&
    provider.workspaceSnapshots?.some((snapshot) => snapshot.modelsPending === true) !== true &&
    !offersModel(provider, model)
  )
    return "model_removed";
  // A backend such as one of fx's can be signed out while its provider is not.
  const backend = provider.models.find((offered) => offered.slug === model)?.subProvider;
  if (
    backend !== undefined &&
    provider.subProviders?.some(
      (sub) => sub.name === backend && sub.unavailableReason !== undefined,
    )
  )
    return "signed_out";
  // The provider refused the sign-in or the model, though its last check said otherwise.
  if (failure?.code === "api_error_401" || failure?.code === "unauthorized") return "signed_out";
  if (failure?.code === "modelNotFound") return "model_removed";
  // A dropped connection, or the provider's API failing: Claude's 5xx such as the 529 overload,
  // or one of Codex's HTTP failures, which it reports as a provider error when the API answered.
  if (
    failure?.class === "transport_error" ||
    /^api_error_5\d\d$/u.test(failure?.code ?? "") ||
    (failure?.class === "provider_error" &&
      (CODEX_HTTP_FAILURES.has(failure.code ?? "") || codexStreamGaveUp(failure.message)))
  )
    return "provider_down";
  return null;
}

// No model metadata names a tier, so the families each provider sells as its top tier are named
// here; a switch Nuko picks on its own avoids them.
const TOP_TIER = /\b(opus|astra|mythos|max|ultra)\b/iu;
const STANDARD_TIER = /\b(sonnet|sol)\b/iu;
const isTopTier = (model: NukoProviderHealth["models"][number]) =>
  TOP_TIER.test(model.slug.replace(/[-_.]/gu, " ")) || TOP_TIER.test(model.name);
const isStandardTier = (model: NukoProviderHealth["models"][number]) =>
  STANDARD_TIER.test(model.slug.replace(/[-_.]/gu, " ")) || STANDARD_TIER.test(model.name);

/**
 * A provider's standard model for a switch, never `exclude`: its default unless top tier, else a
 * standard-tier one, else any below the top tier, else (with `allowTopTier`) a top-tier one. With
 * a backend reported signed out, it lands on a model from one that answers.
 */
const standardModel = (
  provider: NukoProviderHealth,
  exclude: string | undefined,
  allowTopTier: boolean,
): string | undefined => {
  // A warning alone, such as a slow catalog check, leaves every model usable.
  const backendDown =
    provider.status !== "ready" &&
    provider.subProviders?.some((sub) => sub.unavailableReason !== undefined) === true;
  const usable = provider.models.filter(
    (model) =>
      model.slug !== exclude &&
      nukoProviderTrouble(provider, model.slug) === null &&
      (!backendDown || model.subProvider !== undefined),
  );
  const preferred = usable.find((model) => model.isDefault === true);
  if (preferred !== undefined && !isTopTier(preferred)) return preferred.slug;
  const belowTop =
    usable.find(isStandardTier)?.slug ?? usable.find((model) => !isTopTier(model))?.slug;
  if (belowTop !== undefined || !allowTopTier) return belowTop;
  return (preferred ?? usable[0])?.slug;
};

export interface NukoSwitchPreferences {
  /** The backup the Bot has set; it wins when it can answer. */
  readonly backup?: ModelSelection | undefined;
  /** The model the user picks for new threads. */
  readonly userDefault?: ModelSelection | null | undefined;
  /** The model the user last picked on a provider. */
  readonly lastUsed?: ((instanceId: string) => ModelSelection | null | undefined) | undefined;
}

/**
 * Where a one-tap switch takes a Bot whose `failed` model has `trouble`: its backup, then for a
 * removed model the same provider, then the user's own default model, then another provider.
 * On a provider it prefers the model the user last used there, then its standard model, never
 * its most expensive one by default. Null when nothing can answer.
 */
export function nukoSwitchTarget(
  providers: ReadonlyArray<NukoProviderHealth>,
  failed: ModelSelection,
  trouble: NukoProviderTrouble,
  preferences: NukoSwitchPreferences = {},
): ModelSelection | null {
  const find = (instanceId: string) => providers.find((p) => p.instanceId === instanceId);
  const isFailed = (selection: ModelSelection) =>
    selection.instanceId === failed.instanceId && selection.model === failed.model;
  const answers = (selection: ModelSelection | null | undefined): selection is ModelSelection =>
    selection != null &&
    !isFailed(selection) &&
    nukoProviderTrouble(find(selection.instanceId), selection.model) === null;
  // While some backend is signed out, nothing says which one an untagged default runs on, so a
  // remembered pick of it gives way to a model on a backend known to answer.
  const answersForSure = (
    selection: ModelSelection | null | undefined,
  ): selection is ModelSelection => {
    if (!answers(selection)) return false;
    const provider = find(selection.instanceId);
    const offered = provider?.models.find((model) => model.slug === selection.model);
    return !(
      provider !== undefined &&
      offered?.subProvider === undefined &&
      provider.status !== "ready" &&
      provider.subProviders?.some((sub) => sub.unavailableReason !== undefined) === true
    );
  };
  const onProvider = (
    provider: NukoProviderHealth,
    allowTopTier: boolean,
  ): ModelSelection | null => {
    const last = preferences.lastUsed?.(provider.instanceId);
    if (last?.instanceId === provider.instanceId && answersForSure(last)) return last;
    const exclude = provider.instanceId === failed.instanceId ? failed.model : undefined;
    const model = standardModel(provider, exclude, allowTopTier);
    const standard = model === undefined ? null : { instanceId: provider.instanceId, model };
    return answers(standard) ? standard : null;
  };
  if (answers(preferences.backup)) return preferences.backup;
  if (trouble === "model_removed") {
    const same = find(failed.instanceId);
    const target = same === undefined ? null : onProvider(same, true);
    if (target !== null) return target;
  }
  if (
    answersForSure(preferences.userDefault) &&
    preferences.userDefault.instanceId !== failed.instanceId
  )
    return preferences.userDefault;
  // Every provider's models below the top tier first; a top-tier one only when nothing else can.
  for (const allowTopTier of [false, true]) {
    for (const provider of providers) {
      if (provider.instanceId === failed.instanceId) continue;
      const target = onProvider(provider, allowTopTier);
      if (target !== null) return target;
    }
  }
  return null;
}
