import { AuthSettingsWriteScope, type AuthEnvironmentScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const NukoAuthorityEditor = Context.Service<boolean>("Nuko/AuthorityEditor");

// RPC authentication excludes MCP credentials. This grant never travels in a command payload.
export const nukoClientAuthorityEditor =
  (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(NukoAuthorityEditor, scopes.includes(AuthSettingsWriteScope)),
    );
