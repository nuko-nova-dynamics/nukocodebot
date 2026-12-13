import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { GLASS_PRESETS } from "@t3tools/shared/nukoGlass/glassPresets";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { glassModeLook, glassSkyBackgroundImage } from "./glassMobileTheme";

/**
 * Glass's six presets as swatches of their own sky, in the appearance on screen. The same presets
 * as web and desktop; the pick is saved on this phone, as web saves it per device.
 */
export function GlassPresetPicker(props: { readonly disabled: boolean }) {
  const gt = useGT();
  const { glassPreset, setGlassPreset, themeAppearance } = useAppearancePreferences();
  return (
    <View className="gap-3">
      <Text className="px-2 text-sm font-t3-medium text-foreground-muted">
        {gt({ context: "settings section, presets of the Glass theme" })`Glass`}
      </Text>
      <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-3">
        {GLASS_PRESETS.map((preset) => {
          const selected = preset.id === glassPreset;
          const look = glassModeLook(preset.id, themeAppearance);
          return (
            <Pressable
              key={preset.id}
              accessibilityLabel={gt`${{ preset: preset.name }} Glass preset`}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled: props.disabled }}
              className="min-w-24 flex-1 basis-[30%] items-center gap-2 active:scale-[0.96]"
              disabled={props.disabled}
              onPress={() => setGlassPreset(preset.id)}
            >
              <View
                className={cn(
                  "h-20 w-full overflow-hidden rounded-[22px] border-[3px]",
                  selected ? "border-primary" : "border-transparent",
                )}
              >
                <View
                  className="flex-1 items-end justify-end rounded-[19px] p-2"
                  style={{
                    backgroundColor: look.sky[1],
                    experimental_backgroundImage: glassSkyBackgroundImage(
                      preset.id,
                      themeAppearance,
                    ),
                  }}
                >
                  <View
                    className="size-5 items-center justify-center rounded-full"
                    style={{ backgroundColor: look.colors.messageAction }}
                  >
                    {selected ? (
                      <SymbolView
                        name="checkmark"
                        size={10}
                        tintColor={look.colors.messageActionForeground}
                        type="monochrome"
                        weight="bold"
                      />
                    ) : null}
                  </View>
                </View>
              </View>
              <Text
                className={cn(
                  "text-sm",
                  selected ? "font-t3-bold text-foreground" : "text-foreground-muted",
                )}
                numberOfLines={1}
              >
                {preset.name}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
