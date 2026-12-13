import { NUKO_GLASS_THEME_ID } from "@t3tools/shared/themePalettes";
import { StyleSheet, View } from "react-native";

import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { glassFrost, glassModeLook, glassSkyBackgroundImage } from "./glassMobileTheme";

/**
 * The Glass sky and its frost behind one screen, under its content. Each screen paints its own,
 * opaque, so a screen pushing over another never shows the one below. Nothing for other themes.
 */
export function GlassSky() {
  const { themeId, themeAppearance, glassPreset } = useAppearancePreferences();
  if (themeId !== NUKO_GLASS_THEME_ID) return null;
  const frost = glassFrost(glassPreset, themeAppearance);
  return (
    <View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        {
          backgroundColor: glassModeLook(glassPreset, themeAppearance).sky[1],
          experimental_backgroundImage: `linear-gradient(${frost}, ${frost}), ${glassSkyBackgroundImage(glassPreset, themeAppearance)}`,
        },
      ]}
    />
  );
}
