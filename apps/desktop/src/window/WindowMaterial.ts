import type { DesktopWindowMaterial } from "@t3tools/contracts";

/**
 * What the app windows paint behind the web page. The preload reports the same value to the
 * renderer, so both sides read it from here. Imports nothing from Electron for that reason.
 */
export function resolveAppWindowMaterial(platform: NodeJS.Platform): DesktopWindowMaterial {
  return platform === "darwin" ? "vibrancy" : "opaque";
}

/** Fully transparent, in Electron's #AARRGGBB order. */
export const TRANSPARENT_WINDOW_BACKGROUND_COLOR = "#00000000";

export function getOpaqueWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#000000" : "#ffffff";
}

/**
 * macOS window options for the see-through background. The window keeps its frame and shadow
 * (no `transparent: true`): in Electron 44 a `vibrancy` type alone makes the window
 * translucent, and the transparent background color carries through to the web contents.
 */
export const VIBRANCY_WINDOW_OPTIONS = {
  backgroundColor: TRANSPARENT_WINDOW_BACKGROUND_COLOR,
  vibrancy: "under-window",
  visualEffectState: "active",
} as const satisfies Electron.BrowserWindowConstructorOptions;

export type AppWindowMaterialOptions =
  | typeof VIBRANCY_WINDOW_OPTIONS
  | { readonly backgroundColor: string };

export function getAppWindowMaterialOptions(
  platform: NodeJS.Platform,
  shouldUseDarkColors: boolean,
): AppWindowMaterialOptions {
  return resolveAppWindowMaterial(platform) === "vibrancy"
    ? VIBRANCY_WINDOW_OPTIONS
    : { backgroundColor: getOpaqueWindowBackgroundColor(shouldUseDarkColors) };
}
