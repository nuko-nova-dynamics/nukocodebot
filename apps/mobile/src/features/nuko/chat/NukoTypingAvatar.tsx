import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import { View } from "react-native";

import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { BotAvatar } from "../../bots/BotAvatar";
import type { BotIdentity } from "../../bots/useBotSenders";
import { nukoAvatarPlateColor } from "../home/botHomeView";

/** The working Bot's avatar above the composer, on its own color like on the home. */
export function NukoTypingAvatar(props: { readonly bot: BotIdentity }) {
  const { themeAppearance } = useAppearancePreferences();
  const color = botAvatarFor(props.bot.threadId, props.bot.avatar).color;
  return (
    <View
      className="size-7 items-center justify-center rounded-full"
      style={{ backgroundColor: nukoAvatarPlateColor(color, themeAppearance) }}
    >
      <BotAvatar
        threadId={props.bot.threadId}
        choice={props.bot.avatar}
        state="thinking"
        size={20}
      />
    </View>
  );
}
