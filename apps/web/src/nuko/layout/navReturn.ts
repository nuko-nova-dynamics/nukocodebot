import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useLocation, type useNavigate } from "@tanstack/react-router";

import { useNukoConversations } from "./nukoLayout";
import {
  BOTS_HOME_PATH,
  type NavReturnTarget,
  type NavTarget,
  parseNavReturnTarget,
} from "./navModel.logic";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /**
     * nuko: where a thread opened from Bots returns: Bot home or the Bot's chat. It rides on that
     * one history entry, so a thread opened any other way (the thread list, a link, a restart)
     * shows no way back.
     */
    nukoReturnTo?: NavReturnTarget;
  }
}

type Navigate = ReturnType<typeof useNavigate>;

/** The history state that gives the opened thread a way back to `bot`'s chat. */
export function returnToBot(bot: { readonly environmentId: string; readonly id: string }): {
  readonly nukoReturnTo: NavReturnTarget;
} {
  return {
    nukoReturnTo: { kind: "thread", environmentId: bot.environmentId, threadId: bot.id },
  };
}

/** Opens a remembered page, with the history state given. */
export function navigateToNavTarget(
  navigate: Navigate,
  target: NavTarget,
  state?: { readonly nukoReturnTo: NavReturnTarget },
): void {
  const withState = state === undefined ? {} : { state };
  switch (target.kind) {
    case "home":
      void navigate({ to: BOTS_HOME_PATH, ...withState });
      return;
    case "thread":
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: target.environmentId as EnvironmentId,
          threadId: target.threadId as ThreadId,
        },
        ...withState,
      });
      return;
    case "draft":
      void navigate({ to: "/draft/$draftId", params: { draftId: target.draftId }, ...withState });
      return;
    case "linked":
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: {
          viaEnvironmentId: target.viaEnvironmentId,
          linkedEnvironmentId: target.environmentId,
          linkedThreadId: target.threadId,
        },
        ...withState,
      });
  }
}

/** Where this page's back pill returns; null when it was not opened from Bots, or in Classic. */
export function useNavReturnTarget(): NavReturnTarget | null {
  const conversations = useNukoConversations();
  const raw = useLocation({ select: (location) => location.state.nukoReturnTo });
  return conversations ? parseNavReturnTarget(raw) : null;
}
