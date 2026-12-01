import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";

function isTailnetFeed(feed: string | undefined): boolean {
  const url = feed === undefined ? null : URL.parse(feed);
  return url?.protocol === "https:" && url.hostname.endsWith(".ts.net");
}

export function isPackagedNukoUpdateFeed(
  config: Readonly<Record<string, string>> | undefined,
  override: string | undefined,
  mockUpdates: boolean,
): boolean {
  return (
    !mockUpdates &&
    override === undefined &&
    config?.provider === "generic" &&
    isTailnetFeed(config.url)
  );
}

/** Whether this app downloads and installs private updates without asking. */
export function isAutomaticNukoUpdate(
  config: Readonly<Record<string, string>> | undefined,
  override: string | undefined,
  auto: boolean,
): boolean {
  return (
    auto &&
    (override !== undefined
      ? isTailnetFeed(override)
      : isPackagedNukoUpdateFeed(config, undefined, false))
  );
}

export function downloadNukoUpdate<A, E, R>(
  config: Readonly<Record<string, string>> | undefined,
  override: string | undefined,
  auto: boolean,
  download: Effect.Effect<A, E, R>,
): Effect.Effect<void, E, R> {
  return isAutomaticNukoUpdate(config, override, auto) ? Effect.asVoid(download) : Effect.void;
}

export function canOfferNukoUpdate(version: string, appVersion: string, minimum?: string): boolean {
  return (
    desktopUpdateChannelOf(version) === "latest" &&
    compareSemverVersions(version, appVersion) > 0 &&
    (minimum === undefined || compareSemverVersions(version, minimum) >= 0)
  );
}
