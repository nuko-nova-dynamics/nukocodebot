import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";

import { NukoBotChatStyles } from "~/nuko/botUi/NukoBotChat";
import { NukoAvatarFeedback } from "~/nuko/botUi/NukoAvatarFeedback"; // nuko:
import { NukoDesktopPresence } from "~/nuko/botUi/NukoDesktopPresence"; // nuko:
import { useQuietThreadShell } from "~/state/entities";
import { BotAvatar } from "./BotAvatar";
import { resolveBotStatus } from "./botStatus";
import { useBotAvatarReaction } from "./useBotAvatarReaction";
import { useBotBoard } from "./useBotBoard";
import { useNukoConversations } from "~/nuko/layout/nukoLayout"; // nuko:

export function BotHeaderAvatar(props: { threadRef: ScopedThreadRef }) {
  const bot = useQuietThreadShell(props.threadRef);
  const board = useBotBoard(props.threadRef);
  const status = bot === null ? null : resolveBotStatus(bot, board);
  const { pose } = useBotAvatarReaction(scopedThreadKey(props.threadRef), status?.state ?? "idle");
  const [hovered, setHovered] = useState(false);
  const conversations = useNukoConversations(); // nuko: a bigger face, as a messages app shows
  if (bot === null || status === null) return null;
  return (
    <span
      className="mr-2 shrink-0"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <NukoBotChatStyles color={botAvatarFor(bot.id, bot.botConfig?.avatar).color} bot={bot} />
      {bot.botConfig?.standbyOf === undefined ? (
        <NukoDesktopPresence threadRef={props.threadRef} />
      ) : null}
      {/* nuko: perks up, shakes and dozes */}
      <NukoAvatarFeedback threadId={bot.id} idle={status.state === "idle" && status.needsYou === 0}>
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={pose}
          mood={status.mood}
          size={conversations ? 26 : 22}
          live
          followPointer
          act={hovered ? "greet" : null}
        />
      </NukoAvatarFeedback>
    </span>
  );
}
