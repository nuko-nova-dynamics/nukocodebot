import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const NukoAuthorityEditor = Context.Service<boolean>("Nuko/AuthorityEditor");
/** A client that may name where credentials come from: here, a Bot's 1Password secret names. */
export const NukoSecretReferenceEditor = Context.Service<boolean>("Nuko/SecretReferenceEditor");

/** Whether `next` names a secret `current` does not, which needs the providers grant. */
export const nukoAddsSecretNames = (
  current: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
) => (next ?? []).some((name) => !(current ?? []).includes(name));

// RPC authentication excludes MCP credentials. This grant never travels in a command payload.
export const nukoClientAuthorityEditor =
  (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(NukoAuthorityEditor, scopes.includes(AuthSettingsWriteScope)),
      Effect.provideService(NukoSecretReferenceEditor, scopes.includes(AuthProvidersManageScope)),
    );
