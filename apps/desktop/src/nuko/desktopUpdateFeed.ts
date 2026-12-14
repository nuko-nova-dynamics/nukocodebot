import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { NUKO_REPOSITORY } from "@t3tools/shared/nuko/identity";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

function parseTailnetFeed(feed: string | undefined): URL | null {
  const url = feed === undefined ? null : URL.parse(feed);
  return url?.protocol === "https:" && url.hostname.endsWith(".ts.net") ? url : null;
}

function isTailnetFeed(feed: string | undefined): boolean {
  return parseTailnetFeed(feed) !== null;
}

const decodeMacRecoveryFeed = Schema.decodeUnknownOption(
  fromYaml(
    Schema.Union([
      Schema.Struct({
        provider: Schema.Literal("generic"),
        url: Schema.String,
        updaterCacheDirName: Schema.optional(Schema.String),
      }),
      Schema.Struct({
        provider: Schema.Literal("github"),
        owner: Schema.String,
        repo: Schema.String,
        private: Schema.optional(Schema.Literal(false)),
        host: Schema.optional(Schema.Literal("github.com")),
        protocol: Schema.optional(Schema.Literal("https")),
        releaseType: Schema.optional(Schema.String),
        channel: Schema.optional(Schema.String),
        updaterCacheDirName: Schema.optional(Schema.String),
      }),
    ]),
  ),
  // Only recognize the packager's fields. A token, merge key or unfamiliar option is not
  // evidence of a public GitHub distribution.
  { onExcessProperty: "error" },
);

export type StartupRecoverySource = "private-feed" | "github-feed" | "unknown" | "legacy";

/** Classify the embedded destination; this does not prove that a release is available. */
export function packagedMacRecoverySource(raw: string): StartupRecoverySource {
  // The packager does not use dialect directives or explicit tags. YAML readers disagree
  // about some of these (for example, whether YAML 1.1's `off` means boolean false).
  if (/^\uFEFF?%/m.test(raw) || /(?:^|[\s,:[{])!/m.test(raw)) return "unknown";
  const decoded = decodeMacRecoveryFeed(raw);
  if (Option.isNone(decoded)) return "unknown";
  const config = decoded.value;
  if (config.provider === "github") {
    return `${config.owner}/${config.repo}` === NUKO_REPOSITORY ? "github-feed" : "unknown";
  }
  const url = parseTailnetFeed(config.url);
  // Match the packager's URL restrictions without changing the updater's transport rules.
  return url !== null && !url.username && !url.password && !url.search && !url.hash
    ? "private-feed"
    : "unknown";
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
