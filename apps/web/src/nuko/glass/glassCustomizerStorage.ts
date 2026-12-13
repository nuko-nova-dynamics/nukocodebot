import {
  contrastRatio,
  isHexColor,
  normalizeHex,
  relativeLuminance,
  rgbFromHex,
} from "@t3tools/shared/nukoGlass/glassColor";
import {
  DEFAULT_GLASS_PICKS,
  GLASS_BLUR,
  GLASS_CLARITY,
  glassBootColors,
  glassCssVariables,
  isGlassCssVariableSet,
  isGlassPresetId,
  type GlassLook,
  type GlassPicks,
} from "@t3tools/shared/nukoGlass/glassPresets";

/*
 * Picks live in localStorage with their resolved custom properties and splash colors, so the boot
 * script paints them before the app loads. readGlassRecord is the one check for a saved record;
 * index.html's boot script repeats it, and glassBoot.test.ts runs both over the same records.
 */

export const GLASS_CUSTOMIZATION_STORAGE_KEY = "nuko:glass-customization:v1";
const GLASS_CUSTOMIZATION_VERSION = 1;
const BOOT_ROLES = ["background", "foreground", "accent", "chrome"] as const;

type BootColors = ReturnType<typeof glassBootColors>;

type StoredGlassCustomization = Readonly<{
  version: typeof GLASS_CUSTOMIZATION_VERSION;
  preset: GlassPicks["preset"];
  sky: ReadonlyArray<string> | null;
  accent: string | null;
  clarity: number;
  blur: number;
  /** Resolved for the boot script; never read back as picks. */
  css: Record<string, string>;
  boot: BootColors;
}>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isHex = (value: unknown): value is string => isHexColor(value) && value.length === 7;

function isSky(value: unknown): value is ReadonlyArray<string> | null {
  return (
    value === null ||
    (Array.isArray(value) && value.length >= 2 && value.length <= 3 && value.every(isHex))
  );
}

const isInRange = (value: unknown, range: { min: number; max: number }): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;

/**
 * Splash colors the boot script may paint: four hex colors per appearance, a light background in
 * light appearance and a dark one in dark, and text that keeps 4.5:1 on it.
 */
function isBootColors(value: unknown): value is BootColors {
  if (!isRecord(value)) return false;
  return (["light", "dark"] as const).every((mode) => {
    const colors = value[mode];
    if (!isRecord(colors) || !BOOT_ROLES.every((role) => isHex(colors[role]))) return false;
    const ground = (role: "background" | "chrome") =>
      relativeLuminance(rgbFromHex(colors[role] as string));
    const fits = (luminance: number) => (mode === "light" ? luminance >= 0.45 : luminance <= 0.06);
    return (
      fits(ground("background")) &&
      fits(ground("chrome")) &&
      contrastRatio(
        rgbFromHex(colors.foreground as string),
        rgbFromHex(colors.background as string),
      ) >= 4.5
    );
  });
}

export type GlassRecord = Readonly<{
  picks: GlassPicks;
  /** The saved custom properties and splash colors, when they pass every check. */
  resolved: Readonly<{ css: Record<string, string>; boot: BootColors }> | null;
}>;

/**
 * A saved record, or null when it is not one this version can trust: another version, an unknown
 * preset, or any pick out of range. Its resolved half counts only when it holds exactly Glass's
 * custom properties, each with a value it could hold, and splash colors that fit their roles.
 */
export function readGlassRecord(value: unknown): GlassRecord | null {
  if (
    !isRecord(value) ||
    value.version !== GLASS_CUSTOMIZATION_VERSION ||
    !isGlassPresetId(value.preset) ||
    !isSky(value.sky) ||
    !(value.accent === null || isHex(value.accent)) ||
    !isInRange(value.clarity, GLASS_CLARITY) ||
    !isInRange(value.blur, GLASS_BLUR)
  ) {
    return null;
  }
  const picks: GlassPicks = {
    preset: value.preset,
    sky: value.sky === null ? null : value.sky.map((stop) => normalizeHex(stop) ?? stop),
    accent: normalizeHex(value.accent),
    clarity: value.clarity,
    blur: value.blur,
  };
  const resolved =
    isGlassCssVariableSet(value.css) && isBootColors(value.boot)
      ? { css: value.css, boot: value.boot }
      : null;
  return { picks, resolved };
}

/** Picks from a stored value; anything readGlassRecord rejects falls back to the default preset. */
export function parseGlassPicks(raw: string | null): GlassPicks {
  if (!raw) return DEFAULT_GLASS_PICKS;
  try {
    return readGlassRecord(JSON.parse(raw))?.picks ?? DEFAULT_GLASS_PICKS;
  } catch {
    return DEFAULT_GLASS_PICKS;
  }
}

export function serializeGlassCustomization(picks: GlassPicks, look: GlassLook): string {
  const stored: StoredGlassCustomization = {
    version: GLASS_CUSTOMIZATION_VERSION,
    preset: picks.preset,
    sky: picks.sky,
    accent: picks.accent,
    clarity: picks.clarity,
    blur: picks.blur,
    css: glassCssVariables(look),
    boot: glassBootColors(look),
  };
  return JSON.stringify(stored);
}

export function readStoredGlassPicks(storage: Pick<Storage, "getItem"> | undefined): GlassPicks {
  try {
    return parseGlassPicks(storage?.getItem(GLASS_CUSTOMIZATION_STORAGE_KEY) ?? null);
  } catch {
    return DEFAULT_GLASS_PICKS;
  }
}

/** Saves the picks; returns false when storage refuses (private mode, quota). */
export function writeStoredGlassPicks(
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined,
  picks: GlassPicks,
  look: GlassLook,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(GLASS_CUSTOMIZATION_STORAGE_KEY, serializeGlassCustomization(picks, look));
    return true;
  } catch {
    return false;
  }
}
