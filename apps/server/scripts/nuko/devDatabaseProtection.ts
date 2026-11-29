import * as HostProcess from "@t3tools/shared/HostProcess";
import { NUKO_HOME_DIRECTORY } from "@t3tools/shared/nuko/identity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const devDatabaseHomes = Effect.fn("devDatabaseHomes")(function* (sharedHome?: string) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const upstreamHome = path.resolve(home, ".t3");
  const sourceHome = path.resolve(sharedHome ?? upstreamHome);
  const protectedHomes = new Set([
    upstreamHome,
    path.resolve(home, NUKO_HOME_DIRECTORY),
    sourceHome,
  ]);
  return { sourceHome, protectedHomes };
});

export const isInstalledDatabaseDestination = Effect.fn("isInstalledDatabaseDestination")(
  function* (baseDir: string, stateDir: string, protectedHomes: ReadonlySet<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const resolve = (dir: string) =>
      fs.realPath(dir).pipe(
        Effect.orElseSucceed(() => dir),
        Effect.map((canonical) => (platform === "linux" ? canonical : canonical.toLowerCase())),
      );
    const protectedDirs = yield* Effect.forEach(protectedHomes, (home) =>
      Effect.all([resolve(home), resolve(path.join(home, "userdata"))]),
    );
    const [targetHome, targetState] = yield* Effect.all([resolve(baseDir), resolve(stateDir)]);
    return protectedDirs.some(([home, state]) => home === targetHome || state === targetState);
  },
);
