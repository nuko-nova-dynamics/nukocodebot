import type { BotAvatarStatus } from "@t3tools/client-runtime/state/bot-avatar";
import type { NukoMenuBarBotState } from "@t3tools/contracts/nuko/menuBar";

/** A Bot's state on the menu bar: waiting on the owner or stopped, else working, else idle. */
export function nukoMenuBarBotState(status: BotAvatarStatus): NukoMenuBarBotState {
  if (status.needsYou > 0 || status.state === "blocked" || status.state === "waiting") {
    return "attention";
  }
  if (status.state === "working" || status.state === "thinking") return "working";
  return "idle";
}
