import { msg } from "gt-react";

import { anchoredToastManager, toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";

import { onLateClickStopped, stopLateClicks } from "./lateClick";

export function startLateClickGuard(m: MessageResolver): () => void {
  const stopTelling = onLateClickStopped((card) => {
    const title = m(msg("This button just changed. Click or press again to use it."));
    const wouldMoveTheAlerts = card.closest("[data-slot=toast-viewport]") !== null;
    if (wouldMoveTheAlerts)
      anchoredToastManager.add({
        id: "nuko-late-click",
        title,
        priority: "high",
        timeout: 4_000,
        positionerProps: { anchor: card, side: "bottom", align: "end", sideOffset: 8 },
        data: { tooltipStyle: true },
      });
    else toastManager.add({ id: "nuko-late-click", type: "info", title });
  });
  const stopGuard = stopLateClicks(document);
  return () => {
    stopGuard();
    stopTelling();
  };
}
