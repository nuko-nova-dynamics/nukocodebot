import { View } from "react-native";

import { useBarOverlap } from "../../../components/ui/useBarInset";
import type { BotIdentity } from "../../bots/useBotSenders";

/**
 * In a Bot's chat the bar is a clean, solid bar: the screen color fills the space under the glass
 * header, so the messages scrolling under it do not show through. Other chats keep the glass.
 */
export function NukoChatBarBackdrop(props: { readonly bot: BotIdentity | null }) {
  // Zero on Android, where the bar sits in flow and nothing scrolls under it.
  const height = useBarOverlap();
  if (props.bot === null || height === 0) return null;
  return (
    <View
      pointerEvents="none"
      className="absolute inset-x-0 top-0 border-b border-separator bg-screen"
      style={{ height }}
    />
  );
}
