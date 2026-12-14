import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import {
  applyWindowMaterial,
  GLASS_WINDOW_FILE_NAME,
  getPopoutMaterialOptions,
  layer as glassWindowLayer,
  NukoGlassWindow,
} from "./glassWindow.ts";

function layerEnvironment(baseDir: string, platform: NodeJS.Platform) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform,
    processArch: "x64",
    appVersion: "0.0.17",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
      ),
    ),
  );
}

/** Builds the service twice on one state directory, like two launches of the app. */
type LaunchServices =
  | NukoGlassWindow
  | DesktopEnvironment.DesktopEnvironment
  | FileSystem.FileSystem;

/** The real file system, with writes of the Glass file going through `write`. */
type WriteFileString = FileSystem.FileSystem["writeFileString"];
const layerFileSystemWith = (
  write: (
    path: string,
    data: string,
    real: WriteFileString,
  ) => Effect.Effect<void, PlatformError.PlatformError>,
) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      return {
        ...fileSystem,
        writeFileString: (path, data, options) =>
          path.includes(GLASS_WINDOW_FILE_NAME)
            ? Effect.suspend(() => write(path, data, fileSystem.writeFileString))
            : fileSystem.writeFileString(path, data, options),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(NodeServices.layer));

const twoLaunches = (
  platform: NodeJS.Platform,
  first: Effect.Effect<void, PlatformError.PlatformError, LaunchServices>,
  second: Effect.Effect<void, PlatformError.PlatformError, LaunchServices>,
  firstFileSystem: Layer.Layer<FileSystem.FileSystem> = NodeServices.layer,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nuko-glass-window-" });
    const launch = (glassFileSystem: Layer.Layer<FileSystem.FileSystem>) =>
      glassWindowLayer.pipe(
        Layer.provide(glassFileSystem),
        Layer.provideMerge(layerEnvironment(baseDir, platform)),
        Layer.provideMerge(NodeServices.layer),
      );
    yield* first.pipe(Effect.provide(launch(firstFileSystem)));
    yield* second.pipe(Effect.provide(launch(NodeServices.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const readSavedFile = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.readDirectory(environment.stateDir);
  const saved = yield* fileSystem.readFileString(
    environment.path.join(environment.stateDir, GLASS_WINDOW_FILE_NAME),
  );
  return { saved: saved.trim(), leftovers: directory.filter((name) => name.endsWith(".tmp")) };
});

describe("NukoGlassWindow", () => {
  it.effect("opens the next launch with the material Glass left on macOS", () =>
    twoLaunches(
      "darwin",
      Effect.gen(function* () {
        const glassWindow = yield* NukoGlassWindow;
        assert.equal(yield* glassWindow.material, "opaque");
        assert.deepStrictEqual(yield* glassWindow.setGlass(true), {
          material: "vibrancy",
          changed: true,
        });
        assert.deepStrictEqual(yield* glassWindow.setGlass(true), {
          material: "vibrancy",
          changed: false,
        });
      }),
      Effect.gen(function* () {
        assert.equal(yield* (yield* NukoGlassWindow).material, "vibrancy");
      }),
    ),
  );

  it.effect("keeps other platforms opaque while saving the choice", () =>
    twoLaunches(
      "linux",
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* (yield* NukoGlassWindow).setGlass(true), {
          material: "opaque",
          changed: false,
        });
      }),
      Effect.gen(function* () {
        assert.equal(yield* (yield* NukoGlassWindow).material, "opaque");
      }),
    ),
  );

  it.effect("saves the choice as a small file in the state directory", () =>
    twoLaunches(
      "darwin",
      Effect.gen(function* () {
        yield* (yield* NukoGlassWindow).setGlass(true);
      }),
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = environment.path.join(environment.stateDir, GLASS_WINDOW_FILE_NAME);
        assert.equal((yield* fileSystem.readFileString(path)).trim(), '{"glass":true}');
      }),
    ),
  );

  // Live clock: the later request gets real time to finish its own save before the first one lands.
  it.live("saves the last choice when an earlier save finishes after a later request", () => {
    const firstWriteStarted = Deferred.makeUnsafe<void>();
    const releaseFirstWrite = Deferred.makeUnsafe<void>();
    let writes = 0;
    // The first save stalls until the second request is in, as a slow disk would.
    const slowFirstWrite = layerFileSystemWith((path, data, real) => {
      writes += 1;
      if (writes !== 1) return real(path, data);
      return Deferred.succeed(firstWriteStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseFirstWrite)),
        Effect.andThen(real(path, data)),
      );
    });
    return twoLaunches(
      "darwin",
      Effect.gen(function* () {
        const glassWindow = yield* NukoGlassWindow;
        const pickGlass = yield* Effect.forkChild(glassWindow.setGlass(true));
        yield* Deferred.await(firstWriteStarted);
        const leaveGlass = yield* Effect.forkChild(glassWindow.setGlass(false));
        // The later request either finishes its save now or waits behind the stalled one.
        yield* Fiber.await(leaveGlass).pipe(Effect.timeoutOption("200 millis"));
        yield* Deferred.succeed(releaseFirstWrite, undefined);
        yield* Fiber.join(pickGlass);
        assert.deepStrictEqual(yield* Fiber.join(leaveGlass), {
          material: "opaque",
          changed: true,
        });
        assert.equal(yield* glassWindow.material, "opaque");
      }),
      Effect.gen(function* () {
        assert.equal(yield* (yield* NukoGlassWindow).material, "opaque");
        assert.deepStrictEqual(yield* readSavedFile, {
          saved: '{"glass":false}',
          leftovers: [],
        });
      }),
      slowFirstWrite,
    );
  });

  it.effect("keeps the saved file whole when a save is cut short", () => {
    let writes = 0;
    // The second save writes half its text, then the disk fails.
    const failingSecondWrite = layerFileSystemWith((path, data, real) => {
      writes += 1;
      if (writes !== 2) return real(path, data);
      return real(path, data.slice(0, 4)).pipe(
        Effect.andThen(
          Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "writeFileString",
              pathOrDescriptor: path,
            }),
          ),
        ),
      );
    });
    return twoLaunches(
      "darwin",
      Effect.gen(function* () {
        const glassWindow = yield* NukoGlassWindow;
        yield* glassWindow.setGlass(true);
        // The window still follows the request; only the save failed.
        assert.deepStrictEqual(yield* glassWindow.setGlass(false), {
          material: "opaque",
          changed: true,
        });
      }),
      Effect.gen(function* () {
        assert.equal(yield* (yield* NukoGlassWindow).material, "vibrancy");
        assert.deepStrictEqual(yield* readSavedFile, { saved: '{"glass":true}', leftovers: [] });
      }),
      failingSecondWrite,
    );
  });

  it.effect("treats an unreadable saved file as Glass off", () =>
    twoLaunches(
      "darwin",
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.path.join(environment.stateDir, GLASS_WINDOW_FILE_NAME),
          "{not json",
        );
      }),
      Effect.gen(function* () {
        assert.equal(yield* (yield* NukoGlassWindow).material, "opaque");
      }),
    ),
  );
});

describe("Glass window material", () => {
  const fakeWindow = () => ({ setBackgroundColor: vi.fn(), setVibrancy: vi.fn() });

  it("switches an open Mac window between vibrancy and an opaque color", () => {
    const window = fakeWindow();
    applyWindowMaterial(window, "darwin", "vibrancy", false);
    applyWindowMaterial(window, "darwin", "opaque", true);
    assert.deepStrictEqual(window.setVibrancy.mock.calls, [["under-window"], [null]]);
    assert.deepStrictEqual(window.setBackgroundColor.mock.calls, [["#00000000"], ["#000000"]]);
  });

  it("never touches vibrancy off macOS", () => {
    const window = fakeWindow();
    applyWindowMaterial(window, "win32", "vibrancy", false);
    assert.deepStrictEqual(window.setVibrancy.mock.calls, []);
    assert.deepStrictEqual(window.setBackgroundColor.mock.calls, [["#ffffff"]]);
  });

  it("gives a thread pop-out the main window's material", () => {
    assert.deepStrictEqual(getPopoutMaterialOptions("darwin", "vibrancy", "#00000000"), {
      backgroundColor: "#00000000",
      vibrancy: "under-window",
      visualEffectState: "active",
    });
    assert.deepStrictEqual(getPopoutMaterialOptions("darwin", "opaque", "#f3ecf3"), {
      backgroundColor: "#f3ecf3",
      vibrancy: "under-window",
      visualEffectState: "active",
    });
    assert.deepStrictEqual(getPopoutMaterialOptions("linux", "opaque", "#000000"), {
      backgroundColor: "#000000",
    });
  });
});
