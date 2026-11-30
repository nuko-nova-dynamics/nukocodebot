import { nukoIsBot, type OrchestrationV2ThreadShell } from "@t3tools/contracts";

export const presentNukoBotConfig = (thread: OrchestrationV2ThreadShell) =>
  nukoIsBot(thread, true) ? thread.botConfig : null;
