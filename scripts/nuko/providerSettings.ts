// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalDate:off globalConsole:off globalFetch:off - Standalone Nuko test tooling.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface ProviderInstance {
  readonly driver: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly environment?: ReadonlyArray<{ name: string; value: string; sensitive?: boolean }>;
  readonly config?: Record<string, unknown>;
}

export interface MachineSettings {
  readonly file: string;
  readonly instances: Record<string, ProviderInstance>;
  readonly hiddenModels: Record<string, ReadonlyArray<string>>;
  readonly modelOrder: Record<string, ReadonlyArray<string>>;
}

/** Nuko's own settings only, never the official app's. Read only; nothing here writes them. */
export const nukoSettingsFile = (home = NodeOS.homedir()) =>
  NodePath.join(home, ".nuko", "userdata", "settings.json");

export function readMachineSettings(): MachineSettings {
  const file = nukoSettingsFile();
  if (!NodeFS.existsSync(file)) throw new Error(`No Nuko settings at ${file}.`);
  const settings = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
    providerInstances?: Record<string, ProviderInstance>;
    providerModelPreferences?: Record<
      string,
      { hiddenModels?: Array<string>; modelOrder?: Array<string> }
    >;
  };
  const prefs = Object.entries(settings.providerModelPreferences ?? {});
  return {
    file,
    instances: settings.providerInstances ?? {},
    hiddenModels: Object.fromEntries(prefs.map(([id, p]) => [id, p.hiddenModels ?? []])),
    modelOrder: Object.fromEntries(prefs.map(([id, p]) => [id, p.modelOrder ?? []])),
  };
}

/**
 * The subscription relay runs on this machine; anything else could be a paid endpoint. Only a
 * literal loopback address counts (a name such as localhost can resolve elsewhere), with no
 * user name or password in the URL.
 */
export function requireLocalRelay(baseUrl: string) {
  const url = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw new Error(`${baseUrl} is not a relay on this machine's loopback address; refusing it.`);
}

/** The only variables of the launching shell the test servers (and their agents) inherit. */
const INHERITED_ENVIRONMENT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TERM",
  "TZ",
  "LANG",
]);
export function minimalEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        (INHERITED_ENVIRONMENT.has(entry[0]) || entry[0].startsWith("LC_")),
    ),
  );
}

/**
 * The fields of a Claude provider instance a disposable server needs for the relay route, and no
 * others: no key or token is copied, whatever its `sensitive` flag says.
 */
const RELAY_ENVIRONMENT = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
  "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING",
  "ENABLE_TOOL_SEARCH",
]);
export function relayInstance(instance: ProviderInstance, homePath: string): ProviderInstance {
  return {
    driver: instance.driver,
    enabled: true,
    environment: [
      ...(instance.environment ?? [])
        .filter((entry) => RELAY_ENVIRONMENT.has(entry.name))
        .map(({ name, value }) => ({ name, value, sensitive: false })),
      // A placeholder: the local relay holds the credentials.
      { name: "ANTHROPIC_API_KEY", value: "nuko-acceptance-placeholder", sensitive: false },
    ],
    config: {
      ...(typeof instance.config?.binaryPath === "string"
        ? { binaryPath: instance.config.binaryPath }
        : {}),
      homePath,
    },
  };
}

export const envValue = (instance: ProviderInstance | undefined, name: string) =>
  instance?.environment?.find((entry) => entry.name === name)?.value;

/** The first enabled instance of a driver, or the one named. */
export function pickInstance(settings: MachineSettings, driver: string, named?: string) {
  const entries = Object.entries(settings.instances);
  const found = named
    ? entries.find(([id]) => id === named)
    : (entries.find(
        ([, instance]) =>
          instance.driver === driver &&
          instance.enabled !== false &&
          (driver !== "claudeAgent" || envValue(instance, "ANTHROPIC_BASE_URL") !== undefined),
      ) ??
      entries.find(([, instance]) => instance.driver === driver && instance.enabled !== false));
  if (!found) throw new Error(`No ${named ?? driver} provider instance in ${settings.file}.`);
  if (found[1].driver !== driver)
    throw new Error(`Provider instance ${found[0]} uses ${found[1].driver}, not ${driver}.`);
  return { id: found[0], instance: found[1] };
}

/** Model ids the proxy serves now, from an Anthropic-compatible /v1/models. */
export async function liveModels(anthropicBaseUrl: string) {
  // node:http, not fetch: the local relays refuse fetch's Sec-Fetch-Mode header.
  const url = new URL(`${anthropicBaseUrl.replace(/\/+$/, "")}/v1/models`);
  const client = url.protocol === "https:" ? await import("node:https") : await import("node:http");
  const text = await new Promise<string>((resolve, reject) => {
    const request = client.get(url, { timeout: 15_000 }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (data += chunk));
      response.on("end", () =>
        response.statusCode === 200
          ? resolve(data)
          : reject(new Error(`${url} answered ${response.statusCode}.`)),
      );
    });
    request.on("timeout", () => request.destroy(new Error(`${url} timed out.`)));
    request.on("error", reject);
  });
  const body = JSON.parse(text) as { data?: Array<{ id: string }> };
  return new Set((body.data ?? []).map((model) => model.id));
}
