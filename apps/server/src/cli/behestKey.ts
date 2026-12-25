// nuko: the public key Behest checks owner instructions with.
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { loadOwnerInstructionKey } from "../nuko/behest/ownerInstruction.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

export const behestKeyCommand = Command.make("behest-key", authLocationFlags).pipe(
  Command.withDescription(
    "Print the public key Behest checks this server's owner instructions with, so Bots act on your own requests without a second approval.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      const key = yield* ServerSecretStore.ServerSecretStore.pipe(
        Effect.flatMap(loadOwnerInstructionKey),
        Effect.provide(
          ServerSecretStore.layer.pipe(Layer.provideMerge(ServerConfig.layer(config))),
        ),
        Effect.provideService(References.MinimumLogLevel, "Error"),
      );
      yield* Console.log(key.publicKey);
      yield* Console.error(
        `Register it on each Behest agent your Bots act as:\n  behest agents update <agentId> --owner-instruction-key ${key.publicKey}`,
      );
    }),
  ),
);
