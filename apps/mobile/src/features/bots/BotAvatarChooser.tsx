import {
  nukoAvatarNeedsPlate,
  nukoAvatarPlateColor,
} from "@t3tools/client-runtime/nuko/bot-chat-tint"; // nuko:
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_GALLERY,
  botAvatarColorName,
  botAvatarFor,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice, BotAvatarShape } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider"; // nuko:
import { BotAvatar } from "./BotAvatar";

const SWATCH_RING_LIGHT = "#86868b"; // nuko:

// Six columns hold 23 shapes as 6, 6, 6, 5 and 11 colors as 6, 5, each in a 44 pt cell even on a
// 375 pt iPhone; every cell keeps its column, so the last rows line up with the rows above.
const COLUMNS = 6;
const CELL_MIN = 44;
const CELL_MAX = 56;
const CELL = { width: `${100 / COLUMNS}%`, minWidth: CELL_MIN } as const;

/** A random look from the gallery, for a Bot that has not picked one. */
export function randomBotAvatarChoice(): BotAvatarChoice {
  const avatar = BOT_AVATAR_GALLERY[Math.floor(Math.random() * BOT_AVATAR_GALLERY.length)]!;
  return { shape: avatar.definition.id as BotAvatarShape, color: avatar.color };
}

/** A grid of avatar shapes over a grid of colors; picking one keeps the other. */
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
  const m = useMessages();
  const grid = {
    width: "100%",
    maxWidth: COLUMNS * CELL_MAX,
    alignSelf: props.centered ? "center" : "flex-start",
  } as const;
  return (
    <View className={cn("gap-2 p-3", props.disabled && "opacity-45")}>
      <View className="flex-row flex-wrap" style={grid}>
        {BOT_AVATAR_GALLERY.map((avatar) => {
          const shape = avatar.definition.id as BotAvatarShape;
          const selected = shape === currentShape;
          return (
            <View key={shape} className="items-center" style={CELL}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={avatar.definition.name}
                accessibilityState={{ selected, disabled: props.disabled }}
                disabled={props.disabled}
                onPress={() => props.onChange({ shape, color: current.color })}
                className={cn(
                  "size-[44px] items-center justify-center rounded-xl active:opacity-70",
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
            </View>
          );
        })}
      </View>
      <View className="border-t border-separator pt-2">
        <View className="flex-row flex-wrap" style={grid}>
          {BOT_AVATAR_COLORS.map((color) => {
            const selected = color === current.color;
            return (
              <View key={color} className="items-center" style={CELL}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={botAvatarColorName(color, m)}
                  accessibilityState={{ selected, disabled: props.disabled }}
                  disabled={props.disabled}
                  onPress={() => props.onChange({ shape: currentShape, color })}
                  className="size-[44px] items-center justify-center active:opacity-70"
                >
                  <View
                    className={cn(
                      "size-8 items-center justify-center rounded-full border-2",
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
                  </View>
                </Pressable>
              </View>
            );
          })}
        </View>
      </View>
    </View>
  );
}
