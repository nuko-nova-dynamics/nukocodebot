import { nukoArrangeRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import { botWorkersBoard, groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import {
  type NukoMenuBarBot,
  nukoMenuBarParseOpenBotAction,
} from "@t3tools/contracts/nuko/menuBar";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { resolveBotStatus } from "~/components/bot/botStatus";
import { environmentThreadShells } from "~/state/threads";
import { arrangeBotTeams } from "../botUi/botTeamRoster";
import { nukoSidebarLayoutAtom } from "../botUi/sidebarLayout";
import { nukoSidebarBotTree } from "../botUi/sidebarBotTree.logic";
import { nukoConversationsNow } from "../layout/nukoLayout";
import { botKeyOf } from "../layout/useNeedsYou";
import { nukoBotNotificationIcon } from "../notifications/botNotificationIcon";
import { nukoMenuBarBotState } from "./menuBar.logic";

const ICON_PX = 64;
const SEND_DELAY_MS = 250;
const MAX_BOTS = 200;
const MAX_TITLE_CHARS = 200;
// The warning color of the sidebar's needs-you dot.
const DOT_COLOR = "#f5a524";

const icons = new Map<string, Promise<string | null>>();

/** A Bot's avatar for its menu row, with an amber dot on the corner while it needs the owner. */
function menuBarIcon(
  threadId: string,
  choice: BotAvatarChoice | null | undefined,
  dot: boolean,
): Promise<string | null> {
  return nukoBotNotificationIcon(threadId, choice).then((avatar) => {
    if (avatar === undefined) return null;
    if (!dot) return avatar;
    const key = `${avatar}:dot`;
    let icon = icons.get(key);
    if (icon === undefined) {
      icon = new Promise<string | null>((resolve) => {
        const image = new Image(ICON_PX, ICON_PX);
        image.addEventListener("load", () => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = ICON_PX;
          const context = canvas.getContext("2d");
          if (context === null) return resolve(avatar);
          context.drawImage(image, 0, 0, ICON_PX, ICON_PX);
          // A clear ring keeps the dot apart from the avatar at 16px.
          context.globalCompositeOperation = "destination-out";
          context.beginPath();
          context.arc(52, 12, 14, 0, Math.PI * 2);
          context.fill();
          context.globalCompositeOperation = "source-over";
          context.fillStyle = DOT_COLOR;
          context.beginPath();
          context.arc(52, 12, 10, 0, Math.PI * 2);
          context.fill();
          resolve(canvas.toDataURL("image/png"));
        });
        image.addEventListener("error", () => resolve(avatar));
        image.src = avatar;
      });
      icons.set(key, icon);
    }
    return icon;
  });
}

/**
 * Reports the Bots, in the sidebar's order, to the desktop menu-bar icon, and opens a Bot's chat
 * when the owner picks it there. Does nothing where the desktop shows no menu-bar icon. App-lifetime.
 */
export function startNukoMenuBar(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const bridge = window.desktopBridge;
  const menuBar = bridge?.nukoMenuBar;
  if (bridge === undefined || menuBar === undefined) return () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  const send = async () => {
    const current = ++generation;
    const groups = groupBots(registry.get(environmentThreadShells.quietThreadShellsAtom));
    const layout = registry.get(nukoSidebarLayoutAtom);
    const { lead, teams } = nukoConversationsNow()
      ? arrangeBotTeams(groups.bots, layout)
      : { lead: null, teams: null };
    const roster =
      teams ??
      nukoArrangeRoster({
        tree: nukoSidebarBotTree(groups.bots),
        layout,
        keyOf: botKeyOf,
        isPinned: (bot) => bot.pinnedAt !== null,
        sortPinned: sortPinnedThreadsByOrderKey,
      });
    const entries = [
      ...(lead === null ? [] : [{ bot: lead, key: botKeyOf(lead) }]),
      ...roster.pinned,
      ...roster.sections.flatMap((section) => section.entries),
      ...roster.unassigned,
    ].slice(0, MAX_BOTS);
    const bots = await Promise.all(
      entries.map(async ({ bot, key }): Promise<NukoMenuBarBot> => {
        const status = resolveBotStatus(bot, botWorkersBoard(groups, key));
        const state = nukoMenuBarBotState(status);
        return {
          environmentId: bot.environmentId,
          threadId: bot.id,
          title: bot.title.slice(0, MAX_TITLE_CHARS),
          state,
          needsYou: status.needsYou,
          icon: await menuBarIcon(bot.id, bot.botConfig?.avatar, state === "attention"),
        };
      }),
    );
    // A newer list started while the avatars were drawn; it is the one to send.
    if (current !== generation) return;
    await menuBar.setBots({ bots });
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void send().catch(() => undefined), SEND_DELAY_MS);
  };
  const unsubscribe = registry.subscribe(environmentThreadShells.quietThreadShellsAtom, schedule, {
    immediate: true,
  });
  // Reordering or hiding Bots in the sidebar changes the list without a thread update.
  const unsubscribeLayout = registry.subscribe(nukoSidebarLayoutAtom, schedule);
  const stopMenuActions = bridge.onMenuAction((action) => {
    const bot = nukoMenuBarParseOpenBotAction(action);
    if (bot === null) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: bot.environmentId, threadId: bot.threadId },
    });
  });
  return () => {
    unsubscribe();
    unsubscribeLayout();
    stopMenuActions();
    clearTimeout(timer);
    generation += 1;
  };
}
