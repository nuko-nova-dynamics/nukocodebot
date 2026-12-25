import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { botWorkersBoard, groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useQuietThreadShells } from "~/state/entities";

export function useBotBoard(threadRef: ScopedThreadRef) {
  return botWorkersBoard(groupBots(useQuietThreadShells()), scopedThreadKey(threadRef));
}
