import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

class NukoMacSignIdentityError extends Schema.TaggedError<
  NukoMacSignIdentityError,
  { readonly brand: unique symbol }
>()("NukoMacSignIdentityError", { message: Schema.String }) {}

export const resolveNukoMacSignIdentity = Effect.fn("resolveNukoMacSignIdentity")(function* (
  platform: string,
) {
  if (platform !== "mac") return undefined;
  const name = Option.getOrUndefined(
    yield* Config.String("NUKO_DESKTOP_SIGN_IDENTITY").pipe(Config.option),
  )?.trim();
  if (!name) return undefined;
  if (!name.startsWith("Developer ID Application: ")) {
    return yield* new NukoMacSignIdentityError({
      message: "NUKO_DESKTOP_SIGN_IDENTITY must name a Developer ID Application identity.",
    });
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const identities = yield* spawner.string(
    ChildProcess.make("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]),
  );
  const matches = [...identities.matchAll(/^\s*\d+\) ([A-F0-9]{40}) "([^"\n]+)"$/gmu)].filter(
    ([, , identityName]) => identityName === name,
  );
  if (matches.length !== 1) {
    return yield* new NukoMacSignIdentityError({
      message: "NUKO_DESKTOP_SIGN_IDENTITY must match exactly one valid local signing identity.",
    });
  }
  return matches[0]![1]!;
});

export const nukoMacSigningOptions = Effect.fn("nukoMacSigningOptions")(function* (
  identity: string,
) {
  const path = yield* Path.Path;
  return {
    identity,
    type: "distribution",
    forceCodeSigning: true,
    notarize: false,
    sign: yield* path.fromFileUrl(new URL("./signMac.ts", import.meta.url)),
  };
});
