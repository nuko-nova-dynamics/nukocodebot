import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const resolveNukoMacUpdateFeed = Effect.fn("resolveNukoMacUpdateFeed")(function* (
  platform: string,
  signingIdentity: string | undefined,
) {
  const feed = (yield* Config.String("NUKO_DESKTOP_UPDATE_URL").pipe(
    Config.withDefault(""),
  )).trim();
  if (!feed) return undefined;

  const url = URL.parse(feed);
  if (
    platform !== "mac" ||
    !signingIdentity ||
    url?.protocol !== "https:" ||
    !url.hostname.endsWith(".ts.net") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return yield* Effect.die(
      new Error(
        "NUKO_DESKTOP_UPDATE_URL requires a Developer ID signed Mac build and a tailnet HTTPS URL.",
      ),
    );
  }

  return { provider: "generic" as const, url: url.href };
});
