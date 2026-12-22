import { msg } from "gt-react";

import { anchoredToastManager, toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";

import { onLateClickStopped, stopLateClicks } from "./lateClick";

const NOTICE = "nuko-late-click";

export function startLateClickGuard(m: MessageResolver): () => void {
  let alertLeaves: MutationObserver | undefined;
  const stopTelling = onLateClickStopped((card) => {
    alertLeaves?.disconnect();
    const title = m(msg("This button just changed. Click or press again to use it."));
    const alertItIsOn = card.closest("[data-slot=toast-viewport] > *");
    if (alertItIsOn === null) {
      toastManager.add({ id: NOTICE, type: "info", title });
      return;
    }
    anchoredToastManager.add({
      id: NOTICE,
      title,
      priority: "high",
      timeout: 4_000,
      positionerProps: { anchor: alertItIsOn, side: "left", sideOffset: 8 },
      data: { tooltipStyle: true },
    });
    alertLeaves = new MutationObserver(() => {
      if (alertItIsOn.isConnected) return;
      alertLeaves?.disconnect();
      anchoredToastManager.close(NOTICE);
    });
    alertLeaves.observe(alertItIsOn.parentElement!, { childList: true });
  });
  const stopGuard = stopLateClicks(document);
  return () => {
    stopGuard();
    stopTelling();
    alertLeaves?.disconnect();
  };
}
