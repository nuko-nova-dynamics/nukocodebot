import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import {
  readClaudeLaunchArgSettings,
  readClaudeUserSettings,
} from "../../provider/Drivers/ClaudeSkills.ts";

const gatewayEnvKeys = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
];

type LaunchSettingsInput = Omit<Parameters<typeof readClaudeLaunchArgSettings>[0], "settings"> & {
  readonly settings: Pick<ClaudeSettings, "homePath" | "launchArgs"> | undefined;
};
type LaunchSettingsError = Effect.Error<ReturnType<typeof readClaudeLaunchArgSettings>>;

const readStandbySettings = Effect.fn("Standby.claudeSettings")(function* (
  { settings, cwd, fileSystem, path }: LaunchSettingsInput,
  environment: NodeJS.ProcessEnv,
) {
  if (settings === undefined) return undefined;
  const user = yield* readClaudeUserSettings(settings, cwd ?? undefined, environment).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const env = Predicate.isObject(user?.env) ? user.env : {};
  return {
    env: Object.fromEntries(
      gatewayEnvKeys.flatMap((key) => {
        const value = env[key];
        return typeof value === "string" ? [[key, value]] : [];
      }),
    ),
  };
});

// Standby has its own settings source; its launch must not read or parse --settings.
export const claudeSettingsFor =
  (standby: boolean, environment: NodeJS.ProcessEnv) =>
  (
    input: LaunchSettingsInput,
  ): Effect.Effect<Record<string, unknown> | undefined, LaunchSettingsError> =>
    standby ? readStandbySettings(input, environment) : readClaudeLaunchArgSettings(input);
