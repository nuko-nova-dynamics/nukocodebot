import { msg } from "gt-react";

import { anchoredToastManager, toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";

import { onLateClickStopped, stopLateClicks } from "./lateClick";

export function startLateClickGuard(m: MessageResolver): () => void {
  const stopTelling = onLateClickStopped((card) => {
    const title = m(msg("This button just changed. Click or press again to use it."));
    const alertItIsOn = card.closest("[data-slot=toast-viewport] > *");
    if (alertItIsOn !== null)
      anchoredToastManager.add({
        id: "nuko-late-click",
        title,
        priority: "high",
        timeout: 4_000,
        positionerProps: { anchor: alertItIsOn, side: "left", sideOffset: 8 },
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
