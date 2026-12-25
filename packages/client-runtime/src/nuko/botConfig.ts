import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

export const presentNukoBotConfig = (thread: OrchestrationV2ThreadShell) =>
  nukoIsBot(thread, true) ? thread.botConfig : null;
