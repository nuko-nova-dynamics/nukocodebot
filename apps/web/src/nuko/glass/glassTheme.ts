import type { ThemeColors, ThemeDefinition, ThemeVariants } from "@t3tools/shared/themePalettes";

import {
  GLASS_CUSTOMIZATION_STORAGE_KEY,
  readStoredGlassPicks,
  writeStoredGlassPicks,
} from "./glassCustomizerStorage";
import {
  GLASS_CSS_VARIABLE_NAMES,
  glassCssVariables,
  resolveGlassLook,
  type GlassLook,
  type GlassPicks,
} from "@t3tools/shared/nukoGlass/glassPresets";
import { syncGlassWindowMaterial } from "./glassWindowMaterial";

/**
 * Glass's theme id. A built-in shadows a custom theme with the same id, so this one sits outside
 * the custom id format (lowercase letters, digits and hyphens, which is also all a theme name can
 * slug to): no theme a user saved or published, such as one named "Glass" or "Nuko Glass", can
 * hold it.
 */
export const GLASS_THEME_ID = "nuko_glass";

const browserStorage = (): Storage | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
};

let picks: GlassPicks = readStoredGlassPicks(browserStorage());
let look: GlassLook = resolveGlassLook(picks);
let darkVariants: ThemeVariants = { dark: look.dark.colors };
const listeners = new Set<() => void>();

export function getGlassPicks(): GlassPicks {
  return picks;
}

export function subscribeGlassPicks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Sets Glass's custom properties, or removes every one Glass sets and nothing else. */
function applyGlassVariables(root: HTMLElement, active: boolean): void {
  if (active) {
    for (const [name, value] of Object.entries(glassCssVariables(look))) {
      root.style.setProperty(name, value);
    }
    return;
  }
  for (const name of GLASS_CSS_VARIABLE_NAMES) root.style.removeProperty(name);
}

let storedPicksRead = false;

function takePicks(next: GlassPicks): void {
  picks = next;
  look = resolveGlassLook(next);
  darkVariants = { dark: look.dark.colors };
}

/**
 * Takes the saved picks when they differ from this tab's. Another tab may have saved newer picks
 * since this one loaded; reading them first keeps a stale tab from writing its old picks back.
 */
function adoptStoredPicks(): boolean {
  const stored = readStoredGlassPicks(browserStorage());
  if (JSON.stringify(stored) === JSON.stringify(picks)) return false;
  takePicks(stored);
  return true;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== GLASS_CUSTOMIZATION_STORAGE_KEY && event.key !== null) return;
    if (!adoptStoredPicks()) return;
    const root = document.documentElement;
    for (const listener of listeners) listener();
    if (root.dataset.nukoGlass === undefined) return;
    applyGlassVariables(root, true);
    // The accent and the tinted neutrals reach the theme's color roles on a re-apply. Imported
    // late: the theme hook imports this module. An open draft preview stays on screen.
    void import("../../hooks/useTheme").then(({ refreshTheme }) =>
      refreshTheme({ preservePreview: true }),
    );
  });
}

/**
 * Applies and saves new picks. The sky and frost update at once; the caller re-applies the theme
 * (refreshTheme) so the accent and the tinted neutrals reach the theme's color roles.
 */
export function setGlassPicks(next: GlassPicks): void {
  takePicks(next);
  writeStoredGlassPicks(browserStorage(), picks, look);
  if (typeof document !== "undefined" && document.documentElement.dataset.nukoGlass !== undefined) {
    applyGlassVariables(document.documentElement, true);
  }
  for (const listener of listeners) listener();
}

/**
 * glass.css keys every rule on `data-nuko-glass` on the root, which only the built-in Glass theme
 * sets (here and in index.html's boot script), so a custom theme can never switch the skin on.
 * The same switch carries the customizer's custom properties and, in the Mac app, the window's
 * native vibrancy.
 */
export function syncGlassThemeMarker(root: HTMLElement, active: boolean): void {
  // Read-only: only an explicit save writes the record, so a tab can never write back picks that
  // another tab replaced a moment ago.
  let adopted = false;
  if (active && !storedPicksRead) {
    storedPicksRead = true;
    adopted = adoptStoredPicks();
  }
  if (active) root.dataset.nukoGlass = "";
  else delete root.dataset.nukoGlass;
  if (root.style) applyGlassVariables(root, active);
  if (adopted) for (const listener of listeners) listener();
  syncGlassWindowMaterial(
    typeof window === "undefined" ? undefined : window.desktopBridge,
    root,
    active,
  );
}

/**
 * A theme draft shows over Glass while the editor is open. The page drops Glass, but the window
 * keeps its material and saved choice: Glass is still the theme, and returns when the draft closes.
 */
export function hideGlassForDraftPreview(root: HTMLElement): void {
  delete root.dataset.nukoGlass;
  if (root.style) applyGlassVariables(root, false);
}

/*
 * Glass is a built-in theme whose colors follow the customizer: the light colors and the dark
 * variant are read from the current picks, so every place that reads a theme (the palette, the
 * theme cards, a duplicate) sees the customized accent and neutrals.
 */
export const GLASS_THEME: ThemeDefinition = {
  id: GLASS_THEME_ID,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- theme name, untranslated like the shared built-ins
  label: "Glass",
  appearance: "light",
  get colors(): ThemeColors {
    return look.light.colors;
  },
  get variants(): ThemeVariants {
    return darkVariants;
  },
  // The sky is the artwork; the sidebar's stage art would sit on top of it.
  sidebarArtwork: false,
};
