import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";

import { onLateClickStopped, stopLateClicks } from "./lateClick";

export function startLateClickGuard(m: MessageResolver): () => void {
  const stopTelling = onLateClickStopped(() => {
    toastManager.add({
      id: "nuko-late-click",
      type: "info",
      title: m(msg("This is another request. Click or press again to answer it.")),
    });
  });
  const stopGuard = stopLateClicks(document);
  return () => {
    stopGuard();
    stopTelling();
  };
}
