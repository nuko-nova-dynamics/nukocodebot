import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect, useSyncExternalStore } from "react";

import { useNukoLayout } from "../layout/nukoLayout";
import { type AskPlace, desksOnScreen } from "./askPlace";

export function useAskPlace(chat: ScopedThreadRef): AskPlace {
  const key = scopedThreadKey(chat);
  const deskShows = useSyncExternalStore(desksOnScreen.subscribe, () => desksOnScreen.has(key));
  return { conversations: useNukoLayout().layout === "conversations", deskShows };
}

export function useDeskOnScreen(chat: ScopedThreadRef, shows: boolean): void {
  const key = scopedThreadKey(chat);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the feed, before it paints, that this chat's requests stand at its end
  useLayoutEffect(() => (shows ? desksOnScreen.show(key) : undefined), [key, shows]);
}
