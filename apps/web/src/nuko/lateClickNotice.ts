import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";

import { stopLateClicks } from "./lateClick";

export const startLateClickGuard = (m: MessageResolver): (() => void) =>
  stopLateClicks(document, () => {
    toastManager.add({
      id: "nuko-late-click",
      type: "info",
      title: m(msg("Nothing was sent. Click again to answer this request.")),
    });
  });
