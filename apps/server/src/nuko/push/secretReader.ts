import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { nukoSecretsVault, readOnePasswordField, whyUnreadable } from "../linkedCommandOp.ts";
import { nukoLoginPath } from "../loginPath.ts";

export class SecretUnreadable extends Schema.TaggedError<SecretUnreadable>()("SecretUnreadable", {
  why: Schema.String,
}) {}

export const NukoBotSecretReader = Context.Reference<
  (name: string) => Effect.Effect<string, SecretUnreadable>
>("nuko/push/NukoBotSecretReader", {
  defaultValue: () => (name) =>
    Effect.gen(function* () {
      const environment = { ...(yield* HostProcess.Environment), PATH: yield* nukoLoginPath() };
      const vault = nukoSecretsVault(environment);
      return yield* Effect.tryPromise({
        try: (signal) =>
          readOnePasswordField(name, `op://${vault}/${name}/credential`, environment, signal),
        catch: () => "unreadable" as const,
      }).pipe(
        Effect.catch(() =>
          Effect.promise((signal) => whyUnreadable({ name, vault }, environment, signal)).pipe(
            Effect.flatMap((why) => Effect.fail(new SecretUnreadable({ why }))),
          ),
        ),
      );
    }),
});
