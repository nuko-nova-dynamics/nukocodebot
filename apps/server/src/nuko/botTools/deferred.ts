import type { NukoBotTools } from "@t3tools/contracts";
import * as Context from "effect/Context";

/**
 * Tool changes a Bot asked for in its own turn, by thread id; `next` null clears them. A session
 * keeps the tools it opened with, so they apply once the Bot has no turn running
 * (nuko/botHomeMoves.ts). `base` is the saved set the change was made on: an edit saved since wins.
 * In memory: a restart ends every session, and a change not yet applied is lost with it.
 */
export interface NukoDeferredToolChange {
  readonly base: NukoBotTools | null;
  readonly next: NukoBotTools | null;
}

export const NukoDeferredBotTools = Context.Reference<Map<string, NukoDeferredToolChange>>(
  "t3/nuko/botTools/deferred/NukoDeferredBotTools",
  { defaultValue: () => new Map() },
);
