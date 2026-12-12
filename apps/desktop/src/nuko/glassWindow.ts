import type { DesktopWindowMaterial } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

/*
 * nuko: macOS vibrancy for the app windows while Glass is active, switched at runtime with
 * setVibrancy/setBackgroundColor. Electron 44 reads `visualEffectState` from constructor options
 * even without `vibrancy` (native_window_mac.mm, v44.10.1), so app windows always pass it.
 */

const VIBRANCY_TYPE = "under-window";
/** Fully transparent, in Electron's #AARRGGBB order. */
const TRANSPARENT_WINDOW_BACKGROUND_COLOR = "#00000000";
export const GLASS_WINDOW_FILE_NAME = "nuko-glass-window.json";

function resolveWindowMaterial(platform: NodeJS.Platform, glass: boolean): DesktopWindowMaterial {
  return platform === "darwin" && glass ? "vibrancy" : "opaque";
}

function getOpaqueWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#000000" : "#ffffff";
}

/** Constructor options for an app window (main or thread pop-out) with this material. */
export function getWindowMaterialOptions(
  platform: NodeJS.Platform,
  material: DesktopWindowMaterial,
  shouldUseDarkColors: boolean,
): Pick<
  Electron.BrowserWindowConstructorOptions,
  "backgroundColor" | "vibrancy" | "visualEffectState"
> {
  if (platform !== "darwin") {
    return { backgroundColor: getOpaqueWindowBackgroundColor(shouldUseDarkColors) };
  }
  // The window keeps its native frame and shadow: no `transparent: true`.
  return material === "vibrancy"
    ? {
        backgroundColor: TRANSPARENT_WINDOW_BACKGROUND_COLOR,
        vibrancy: VIBRANCY_TYPE,
        visualEffectState: "active",
      }
    : {
        backgroundColor: getOpaqueWindowBackgroundColor(shouldUseDarkColors),
        visualEffectState: "active",
      };
}

/** A thread pop-out draws the main page's root, so it takes the main window's material. */
export function getPopoutMaterialOptions(
  platform: NodeJS.Platform,
  material: DesktopWindowMaterial,
  mainBackgroundColor: string,
): Pick<
  Electron.BrowserWindowConstructorOptions,
  "backgroundColor" | "vibrancy" | "visualEffectState"
> {
  if (platform === "darwin" && material === "vibrancy") {
    return getWindowMaterialOptions(platform, material, false);
  }
  return {
    backgroundColor: mainBackgroundColor,
    ...(platform === "darwin" ? { visualEffectState: "active" as const } : {}),
  };
}

type MaterialWindow = Pick<Electron.BrowserWindow, "setBackgroundColor" | "setVibrancy">;

/** Puts an existing app window on a material. A theme color would cover the vibrancy. */
export function applyWindowMaterial(
  window: MaterialWindow,
  platform: NodeJS.Platform,
  material: DesktopWindowMaterial,
  shouldUseDarkColors: boolean,
): void {
  if (platform !== "darwin") {
    window.setBackgroundColor(getOpaqueWindowBackgroundColor(shouldUseDarkColors));
    return;
  }
  if (material === "vibrancy") {
    window.setBackgroundColor(TRANSPARENT_WINDOW_BACKGROUND_COLOR);
    window.setVibrancy(VIBRANCY_TYPE);
    return;
  }
  window.setVibrancy(null);
  window.setBackgroundColor(getOpaqueWindowBackgroundColor(shouldUseDarkColors));
}

const GlassWindowDocument = Schema.fromJsonString(Schema.Struct({ glass: Schema.Boolean }));
const decodeGlassWindowDocument = Schema.decodeUnknownEffect(GlassWindowDocument);
const encodeGlassWindowDocument = Schema.encodeEffect(GlassWindowDocument);

export class NukoGlassWindow extends Context.Service<
  NukoGlassWindow,
  {
    /** The material app windows get now (vibrancy only on macOS while Glass is active). */
    readonly material: Effect.Effect<DesktopWindowMaterial>;
    /** Saves whether Glass is active; reports the material and whether it changed. */
    readonly setGlass: (
      glass: boolean,
    ) => Effect.Effect<{ readonly material: DesktopWindowMaterial; readonly changed: boolean }>;
  }
>()("@t3tools/desktop/nuko/glassWindow/NukoGlassWindow") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const filePath = environment.path.join(environment.stateDir, GLASS_WINDOW_FILE_NAME);
  const tempPath = `${filePath}.tmp`;
  // A missing or unreadable file means Glass was never on: the stock opaque window.
  const saved = yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodeGlassWindowDocument),
    Effect.map((document) => document.glass),
    Effect.orElseSucceed(() => false),
  );
  // What the last request asked for, and what the file holds.
  const wantedRef = yield* Ref.make(saved);
  const savedRef = yield* Ref.make(saved);
  const saveLock = yield* Semaphore.make(1);

  // A temp file renamed over the old one, so a failed or cut-short write never leaves half a file.
  const writeFile = (glass: boolean) =>
    encodeGlassWindowDocument({ glass }).pipe(
      Effect.flatMap((encoded) =>
        fileSystem
          .makeDirectory(environment.stateDir, { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFileString(tempPath, `${encoded}\n`)),
            Effect.andThen(fileSystem.rename(tempPath, filePath)),
          ),
      ),
    );

  // One save at a time, and each saves the latest request rather than its own, so saves that
  // finish out of order cannot leave an older choice on disk.
  const saveLatest = saveLock.withPermits(1)(
    Effect.gen(function* () {
      const glass = yield* Ref.get(wantedRef);
      if (glass === (yield* Ref.get(savedRef))) return;
      yield* writeFile(glass).pipe(
        Effect.andThen(Ref.set(savedRef, glass)),
        Effect.catch((cause) =>
          fileSystem
            .remove(tempPath, { force: true })
            .pipe(
              Effect.ignore,
              Effect.andThen(Effect.logWarning("Could not save the Glass window material.", cause)),
            ),
        ),
      );
    }),
  );

  return NukoGlassWindow.of({
    material: Ref.get(wantedRef).pipe(
      Effect.map((glass) => resolveWindowMaterial(environment.platform, glass)),
    ),
    setGlass: Effect.fn("desktop.nuko.glassWindow.setGlass")(function* (glass) {
      const previous = yield* Ref.getAndSet(wantedRef, glass);
      yield* saveLatest;
      const material = resolveWindowMaterial(environment.platform, glass);
      return {
        material,
        changed: material !== resolveWindowMaterial(environment.platform, previous),
      };
    }),
  });
});

export const layer = Layer.effect(NukoGlassWindow, make);

export const layerTest = (input: { readonly platform: NodeJS.Platform; readonly glass: boolean }) =>
  Layer.effect(
    NukoGlassWindow,
    Effect.gen(function* () {
      const glassRef = yield* Ref.make(input.glass);
      return NukoGlassWindow.of({
        material: Ref.get(glassRef).pipe(
          Effect.map((glass) => resolveWindowMaterial(input.platform, glass)),
        ),
        setGlass: Effect.fn("NukoGlassWindow.setGlass")(function* (glass) {
          const previous = yield* Ref.getAndSet(glassRef, glass);
          const material = resolveWindowMaterial(input.platform, glass);
          return {
            material,
            changed: material !== resolveWindowMaterial(input.platform, previous),
          };
        }),
      });
    }),
  );
