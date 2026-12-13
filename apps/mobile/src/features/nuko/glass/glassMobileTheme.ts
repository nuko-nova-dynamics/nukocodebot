import {
  DEFAULT_GLASS_PICKS,
  GLASS_CLARITY,
  resolveGlassLook,
  type GlassModeLook,
  type GlassPresetId,
} from "@t3tools/shared/nukoGlass/glassPresets";
import { NUKO_GLASS_THEME_ID, type ThemeColors } from "@t3tools/shared/themePalettes";
import {
  createMobileThemeVariables,
  getMobileThemeColors,
  type MobileThemeId,
  type MobileThemeAppearance,
  type MobileThemeVariables,
} from "@t3tools/shared/mobileTheme";

/*
 * Glass on the phone, from the same presets and readability floors as web. Each screen paints the
 * sky and one frost layer over it (GlassSky); the surfaces on it stay clear, so tints never stack,
 * and the Liquid Glass bars refract the sky. Cards are denser glass; sheets and code stay solid.
 */

export const DEFAULT_GLASS_PRESET: GlassPresetId = DEFAULT_GLASS_PICKS.preset;

const looks = new Map<GlassPresetId, ReturnType<typeof resolveGlassLook>>();

/** The preset as web resolves it at its clearest readable setting, with no custom picks. */
export function glassModeLook(
  preset: GlassPresetId,
  appearance: MobileThemeAppearance,
): GlassModeLook {
  let look = looks.get(preset);
  if (look === undefined) {
    look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset, clarity: GLASS_CLARITY.max });
    looks.set(preset, look);
  }
  return look[appearance];
}

/**
 * The tint at an alpha, as 8-digit hex. Code that flattens a color over a surface reads the first
 * six digits, so it lands on the tint rather than black, which is close to what the glass shows.
 */
function tintAt(tint: string, alpha: number): string {
  return `${tint}${Math.round(Math.min(1, Math.max(0, alpha)) * 255)
    .toString(16)
    .padStart(2, "0")}`;
}

export function glassMobileThemeVariables(
  preset: GlassPresetId,
  appearance: MobileThemeAppearance,
): MobileThemeVariables {
  const look = glassModeLook(preset, appearance);
  const { colors } = look;
  const base = createMobileThemeVariables(colors, appearance, colors.surfaceRaised, [
    colors.messageAction,
    colors.messageActionForeground,
  ]);
  const clear = tintAt(look.tint, 0);
  const dense = tintAt(look.tint, look.alphas.dense);
  return {
    ...base,
    // GlassSky paints the frost once per screen; nested screens, lists and rows stay clear.
    "--color-screen": clear,
    "--color-thread-canvas": clear,
    "--color-drawer": clear,
    "--color-card": dense,
    "--color-grouped-card": dense,
    "--color-input": dense,
    // The bars are Liquid Glass over the sky; the status bar has nothing of its own to paint.
    "--color-header": clear,
    "--color-status-bar": clear,
  };
}

/** The frost over the sky: the pane tint at the workspace's readable alpha. */
export function glassFrost(preset: GlassPresetId, appearance: MobileThemeAppearance): string {
  const look = glassModeLook(preset, appearance);
  return tintAt(look.tint, look.alphas.workspace);
}

/**
 * The sky as web's glass.css paints it: light from above and two soft cloud banks by day, the
 * light low on the horizon at night. React Native has no color-mix, so partial colors are 8-digit
 * hex.
 */
export function glassSkyBackgroundImage(
  preset: GlassPresetId,
  appearance: MobileThemeAppearance,
): string {
  const { sky, deep, glow } = glassModeLook(preset, appearance);
  const [top, middle, bottom] = sky;
  if (appearance === "light") {
    return [
      `radial-gradient(ellipse 90% 40% at 88% -6%, ${glow} 0%, ${glow}00 70%)`,
      `radial-gradient(ellipse 82% 11% at 64% 68%, ${tintAt(deep, 0.85)} 0%, ${deep}00 72%)`,
      `radial-gradient(ellipse 66% 7% at 24% 44%, ${tintAt(deep, 0.55)} 0%, ${deep}00 72%)`,
      `radial-gradient(ellipse 100% 34% at 8% 104%, ${bottom} 0%, ${bottom}00 70%)`,
      `linear-gradient(176deg, ${top} 0%, ${middle} 50%, ${bottom} 100%)`,
    ].join(", ");
  }
  return [
    `radial-gradient(ellipse 110% 30% at 64% 106%, ${glow} 0%, ${glow}00 72%)`,
    `radial-gradient(ellipse 80% 10% at 40% 60%, ${tintAt(bottom, 0.6)} 0%, ${bottom}00 72%)`,
    `radial-gradient(ellipse 70% 30% at 20% 4%, ${deep} 0%, ${deep}00 72%)`,
    `linear-gradient(178deg, ${top} 0%, ${middle} 56%, ${bottom} 100%)`,
  ].join(", ");
}

/** A theme's solid colors, with Glass's from its preset, for renderers that cannot show the sky. */
export function mobilePaletteColors(
  themeId: Exclude<MobileThemeId, "material-you">,
  appearance: MobileThemeAppearance,
  glassPreset: GlassPresetId = DEFAULT_GLASS_PRESET,
): ThemeColors {
  return themeId === NUKO_GLASS_THEME_ID
    ? glassModeLook(glassPreset, appearance).colors
    : getMobileThemeColors(themeId, appearance);
}

/** The colors a theme card's preview orb shows for Glass. */
export function glassPreviewColors(preset: GlassPresetId, appearance: MobileThemeAppearance) {
  const look = glassModeLook(preset, appearance);
  return {
    canvas: look.sky[1],
    accent: look.sky[0],
    messageAction: look.colors.messageAction,
  };
}
