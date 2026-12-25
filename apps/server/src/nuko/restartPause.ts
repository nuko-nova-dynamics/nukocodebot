import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const decodePause = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ until: Schema.Number })),
);

/**
 * Whether an update waits to restart this server, from the file the update job renews while it
 * waits (scripts/nuko/maintenance.ts `pauseLaunches`). An expired or unreadable file is no pause,
 * so an update that died cannot hold routines.
 */
export const readRestartPause = Effect.fn("NukoRestartPause.read")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pause = yield* fs
    .readFileString(path.join(baseDir, "update", "restart-pending.json"))
    .pipe(Effect.flatMap(decodePause), Effect.option);
  return Option.isSome(pause) && pause.value.until > (yield* Clock.currentTimeMillis);
});

/** Reads the pause where the server's config and files are at hand; elsewhere nothing pauses. */
const restartPauseCheck = Effect.gen(function* () {
  const files = Option.all({
    config: yield* Effect.serviceOption(ServerConfig.ServerConfig),
    fs: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
  });
  if (Option.isNone(files)) return Effect.succeed(false);
  return readRestartPause().pipe(
    Effect.provideService(ServerConfig.ServerConfig, files.value.config),
    Effect.provideService(FileSystem.FileSystem, files.value.fs),
    Effect.provideService(Path.Path, files.value.path),
    Effect.orElseSucceed(() => false),
  );
});

export class NukoRestartPause extends Context.Reference<Effect.Effect<boolean>>(
  "t3/nuko/NukoRestartPause",
  { defaultValue: () => Effect.succeed(false) },
) {}

export const restartPauseLayer = Layer.effect(NukoRestartPause, restartPauseCheck);

// Schedule.isMissedFixedTimeRun drops a clock-time run more than 10 minutes late.
const FIXED_TIME_HOLD_MS = 8 * 60_000;

/**
 * The due scheduled tasks that may start now. While an update waits to restart, the rest stay
 * due and start once the pause ends. A clock-time routine is held only until shortly before it
 * would count as missed, so a restart at the quiet time does not cut it short or lose its run.
 */
export const nukoReleasedTasks = Effect.fn("NukoRestartPause.releasedTasks")(function* <
  T extends Pick<ScheduledTask, "schedule" | "nextRunAt">,
>(tasks: ReadonlyArray<T>) {
  if (!(yield* Effect.flatten(NukoRestartPause))) return tasks;
  const now = yield* Clock.currentTimeMillis;
  return tasks.filter(
    (task) =>
      task.schedule.type === "fixed_time" &&
      task.nextRunAt !== null &&
      now - Date.parse(task.nextRunAt) >= FIXED_TIME_HOLD_MS,
  );
});
