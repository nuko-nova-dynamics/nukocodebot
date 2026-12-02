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

const defaultModel = (provider: NukoProviderHealth) =>
  (provider.models.find((model) => model.isDefault === true) ?? provider.models[0])?.slug;

/**
 * The model a switch to `provider` lands on: its default when it is fully ready, else a model
 * on a backend that answers, since a warning can mean its default backend is signed out.
 */
const switchModel = (provider: NukoProviderHealth) => {
  if (provider.status === "ready") return defaultModel(provider);
  return (
    provider.models.find(
      (model) =>
        model.subProvider !== undefined && nukoProviderTrouble(provider, model.slug) === null,
    )?.slug ?? defaultModel(provider)
  );
};

/**
 * Where a one-tap switch takes a Bot whose `failed` model has `trouble`: its backup when that can
 * answer, else the same provider's default model for a removed model, else the first other
 * provider that can answer, on its default model. Null when nothing can.
 */
export function nukoSwitchTarget(
  providers: ReadonlyArray<NukoProviderHealth>,
  failed: ModelSelection,
  trouble: NukoProviderTrouble,
  backup?: ModelSelection,
): ModelSelection | null {
  const find = (instanceId: string) => providers.find((p) => p.instanceId === instanceId);
  const answers = (selection: ModelSelection) =>
    nukoProviderTrouble(find(selection.instanceId), selection.model) === null;
  if (
    backup !== undefined &&
    (backup.instanceId !== failed.instanceId || backup.model !== failed.model) &&
    answers(backup)
  )
    return backup;
  if (trouble === "model_removed") {
    const same = find(failed.instanceId);
    const model = same === undefined ? undefined : defaultModel(same);
    if (model !== undefined && model !== failed.model && answers({ ...failed, model }))
      return { instanceId: failed.instanceId, model };
  }
  for (const provider of providers) {
    if (provider.instanceId === failed.instanceId) continue;
    const model = switchModel(provider);
    if (model === undefined) continue;
    if (nukoProviderTrouble(provider, model) === null)
      return { instanceId: provider.instanceId, model };
  }
  return null;
}
