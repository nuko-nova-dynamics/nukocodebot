// oxlint-disable effecttsgo/node-builtin-import -- Checks the instabox CLI's saved sign-in file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  NUKO_OPTIONAL_SERVICES_WS_METHODS,
  type NukoOptionalServices,
} from "@t3tools/contracts/nuko/optionalServices";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettingsService from "../serverSettings.ts";
import { resolveCli } from "./boxes/instabox.ts";
import { nukoLoginPath } from "./loginPath.ts";
import { hasOnePasswordAccess } from "./linkedCommandOp.ts";
import { hindsightBanksReady } from "./memory/banks.ts";
import { configuredSettings, type MemorySettings } from "./memory/config.ts";

/** Where the instabox CLI saves its sign-in (its `configDir`): XDG_CONFIG_HOME, else ~/.config. */
const instaboxCredentialsFile = (env: NodeJS.ProcessEnv) =>
  NodePath.join(
    env.XDG_CONFIG_HOME || NodePath.join(env.HOME || NodeOS.homedir(), ".config"),
    "instabox",
    "credentials.json",
  );

const trimSlashes = (value: unknown) => String(value ?? "").replace(/\/+$/u, "");

/** The server the instabox CLI talks to, read from the same variables in the same order. */
const instaboxServer = (env: NodeJS.ProcessEnv) =>
  trimSlashes(
    env.INSTABOX_SERVER || env.INSTABOX_API_URL || env.INSTABOX_API || "https://api.instabox.sh",
  );

/** The CLI takes a saved access token only with more than a minute left before it expires. */
const ACCESS_TOKEN_MARGIN_MS = 60_000;

/**
 * Whether the CLI's saved sign-in still works without a new login, by the CLI's own rules
 * (instabox `signedIn` in `bin/instabox.mjs`): saved for the server it talks to, then an API key
 * from `instabox login --agent`, an access token with more than a minute left, or a refresh token
 * that has not expired.
 */
const instaboxSignedIn = (env: NodeJS.ProcessEnv, nowMs: number) => {
  const saved: unknown = JSON.parse(NodeFS.readFileSync(instaboxCredentialsFile(env), "utf8"));
  if (typeof saved !== "object" || saved === null) return false;
  const c = saved as Record<string, unknown>;
  if (trimSlashes(c.server) !== instaboxServer(env)) return false;
  if (c.apiKey) return true;
  // `new Date(expiresAt) - now` as the CLI computes it: a missing or bad date never counts.
  const msLeft = (expiresAt: unknown) =>
    (typeof expiresAt === "number"
      ? expiresAt
      : typeof expiresAt === "string"
        ? Date.parse(expiresAt)
        : Number.NaN) - nowMs;
  return (
    (Boolean(c.accessToken) && msLeft(c.accessExpiresAt) > ACCESS_TOKEN_MARGIN_MS) ||
    (Boolean(c.refreshToken) && msLeft(c.refreshExpiresAt) > 0)
  );
};

/**
 * instabox is set up when its CLI is found (as box tools find it) and has an API key or a working
 * sign-in. Read from local files only: nothing here asks instabox anything. A file it cannot read
 * means not set up.
 */
export const instaboxConfigured = (
  path: string,
  windows: boolean,
  env: NodeJS.ProcessEnv,
  systemDirs: ReadonlyArray<string>,
  nowMs: number,
): boolean => {
  try {
    const cli = resolveCli(path, windows, { env, home: env.HOME || NodeOS.homedir(), systemDirs });
    if ("error" in cli) return false;
    if (cli.env.INSTABOX_API_KEY?.trim()) return true;
    return instaboxSignedIn(cli.env, nowMs);
  } catch {
    return false;
  }
};

/**
 * Whether a Bot can save to shared memory, matching BotMemory.save: with Hindsight set, it needs
 * banks BotMemory accepts (hindsightBanksReady); without Hindsight, it needs Graphiti, since
 * Honcho does not save.
 */
const sharedMemoryStatus = (memory: MemorySettings) => {
  const { hindsight } = memory;
  if (hindsight !== undefined) {
    return hindsightBanksReady(hindsight)
      ? { sharedMemory: true }
      : { sharedMemory: false, sharedMemoryMissing: "banks" };
  }
  if (memory.graphiti !== undefined) return { sharedMemory: true };
  if (memory.honcho !== undefined) return { sharedMemory: false, sharedMemoryMissing: "saver" };
  return { sharedMemory: false };
};

/** Server variables the Claude and Codex providers read to reach models through a proxy. */
const PROVIDER_BASE_URL_VARIABLES = ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"] as const;
const BASE_URL_VARIABLE = /_BASE_URL$/u;

/**
 * Whether agents reach models through a proxy: the server's environment sets a provider base URL,
 * an enabled provider instance sets a `*_BASE_URL` variable, or a CLIProxyAPI hub is connected for
 * usage. A proxy set in an agent's own config (such as a CODEX_HOME config file) is invisible here.
 */
export const nukoModelProxyConfigured = (
  env: NodeJS.ProcessEnv,
  settings: Pick<ServerSettings, "providerInstances" | "usageLimitSources"> | undefined,
): boolean =>
  PROVIDER_BASE_URL_VARIABLES.some((name) => Boolean(env[name]?.trim())) ||
  (settings !== undefined &&
    (Object.values(settings.providerInstances).some(
      (instance) =>
        instance.enabled !== false &&
        (instance.environment ?? []).some(
          (variable) =>
            BASE_URL_VARIABLE.test(variable.name) &&
            // A secret reference counts as set.
            (typeof variable.value !== "string" || variable.value.trim() !== ""),
        ),
    ) ||
      Object.values(settings.usageLimitSources).some(
        (source) => source.enabled && source.kind === "cliproxy",
      )));

export const readNukoOptionalServices = (
  env: NodeJS.ProcessEnv,
  instabox: boolean,
  memory: MemorySettings = configuredSettings,
  settings?: Pick<ServerSettings, "providerInstances" | "usageLimitSources">,
): NukoOptionalServices => ({
  ...(sharedMemoryStatus(memory) as Pick<
    NukoOptionalServices,
    "sharedMemory" | "sharedMemoryMissing"
  >),
  onePassword: hasOnePasswordAccess(env),
  instabox,
  modelProxy: nukoModelProxyConfigured(env, settings),
});

const SYSTEM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

/**
 * The instabox check, run on each Settings request so a sign-in made meanwhile shows. Only the
 * login-shell PATH is cached (by nukoLoginPath); finding the CLI on it and reading its saved
 * sign-in are local file reads.
 */
const currentInstaboxConfigured = Effect.fn("Nuko.instaboxConfigured")(function* (
  env: NodeJS.ProcessEnv,
) {
  const now = yield* Clock.currentTimeMillis;
  const path = yield* nukoLoginPath().pipe(Effect.orElseSucceed(() => env.PATH ?? ""));
  const platform = yield* HostProcess.Platform;
  return instaboxConfigured(path, platform === "win32", env, SYSTEM_DIRS, now);
});

/** Which optional services this server has configured, from its environment and settings. */
const currentNukoOptionalServices = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService).pipe(
    Effect.flatMap((service) =>
      service._tag === "Some" ? service.value.getSettings : Effect.undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const env = yield* HostProcess.Environment;
  const instabox = yield* currentInstaboxConfigured(env).pipe(Effect.orElseSucceed(() => false));
  return readNukoOptionalServices(env, instabox, configuredSettings, settings);
});

/** The descriptor with which optional services this server has configured. */
export const withNukoOptionalServices = (descriptor: ExecutionEnvironmentDescriptor) =>
  currentNukoOptionalServices.pipe(
    Effect.map((nukoOptionalServices) => ({
      ...descriptor,
      capabilities: { ...descriptor.capabilities, nukoOptionalServices },
    })),
  );

/** The WebSocket handler Settings calls when it opens, so a sign-in made meanwhile shows. */
export const nukoOptionalServicesRpcHandlers = Effect.succeed({
  [NUKO_OPTIONAL_SERVICES_WS_METHODS.get]: (_input: Record<string, never>) =>
    currentNukoOptionalServices,
});
