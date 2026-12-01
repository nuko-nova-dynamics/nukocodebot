import {
  nukoAvatarNeedsPlate,
  nukoAvatarPlateColor,
} from "@t3tools/client-runtime/nuko/bot-chat-tint"; // nuko:
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_GALLERY,
  botAvatarFor,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice, BotAvatarShape } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider"; // nuko:
import { BotAvatar } from "./BotAvatar";

const SWATCH_RING_LIGHT = "#86868b"; // nuko:

/** A random look from the gallery, for a Bot that has not picked one. */
export function randomBotAvatarChoice(): BotAvatarChoice {
  const avatar = BOT_AVATAR_GALLERY[Math.floor(Math.random() * BOT_AVATAR_GALLERY.length)]!;
  return { shape: avatar.definition.id as BotAvatarShape, color: avatar.color };
}

/** A grid of avatar shapes over a row of colors; picking one keeps the other. */
export function BotAvatarChooser(props: {
  /** Seeds the look while `value` is null. */
  readonly threadId: string;
  readonly value: BotAvatarChoice | null;
  readonly disabled: boolean;
  readonly onChange: (avatar: BotAvatarChoice) => void;
  readonly centered?: boolean;
}) {
  const current = botAvatarFor(props.threadId, props.value);
  const currentShape = current.definition.id as BotAvatarShape;
  const { themeAppearance } = useAppearancePreferences(); // nuko:
  const plate = nukoAvatarNeedsPlate(current.color)
    ? nukoAvatarPlateColor(current.color, themeAppearance)
    : null; // nuko:
  return (
    <View className={cn("gap-3 p-3", props.disabled && "opacity-45")}>
      <View className={cn("flex-row flex-wrap gap-1", props.centered && "justify-center")}>
        {BOT_AVATAR_GALLERY.map((avatar) => {
          const shape = avatar.definition.id as BotAvatarShape;
          const selected = shape === currentShape;
          return (
            <Pressable
              key={shape}
              accessibilityRole="button"
              accessibilityLabel={avatar.definition.name}
              accessibilityState={{ selected, disabled: props.disabled }}
              disabled={props.disabled}
              onPress={() => props.onChange({ shape, color: current.color })}
              className={cn(
                "size-11 items-center justify-center rounded-xl active:opacity-70",
                selected && "bg-subtle-strong",
              )}
            >
              {
                // nuko: a white or black Bot sits on its plate, as in the chat, so it shows.
                <View
                  className="size-9 items-center justify-center rounded-full"
                  style={plate === null ? undefined : { backgroundColor: plate }}
                >
                  <BotAvatar
                    threadId={props.threadId}
                    choice={{ shape, color: current.color }}
                    state="idle"
                    size={plate === null ? 30 : 26}
                  />
                </View>
              }
            </Pressable>
          );
        })}
      </View>
      <View
        className={cn(
          "flex-row flex-wrap gap-2 border-t border-separator pt-3",
          props.centered && "justify-center",
        )}
      >
        {BOT_AVATAR_COLORS.map((color) => {
          const selected = color === current.color;
          return (
            <Pressable
              key={color}
              accessibilityRole="button"
              accessibilityLabel={color}
              accessibilityState={{ selected, disabled: props.disabled }}
              disabled={props.disabled}
              hitSlop={4}
              onPress={() => props.onChange({ shape: currentShape, color })}
              className={cn(
                "size-8 items-center justify-center rounded-full border-2 active:opacity-70",
                selected ? "border-foreground" : "border-transparent",
              )}
            >
              <View
                className="size-6 rounded-full border border-separator"
                style={{
                  backgroundColor: color,
                  // nuko: a gray ring 3.3:1 on the light card, so the white swatch shows.
                  ...(themeAppearance === "light" ? { borderColor: SWATCH_RING_LIGHT } : {}),
                }}
              />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
