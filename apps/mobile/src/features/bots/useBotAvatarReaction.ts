import {
  type AvatarState,
  type BotAvatarState,
  botAvatarReaction,
  botLiveMomentMs,
} from "@t3tools/client-runtime/state/bot-avatar";
import { useEffect, useState } from "react";

/**
 * The pose an avatar shows and whether it is reacting: for a moment after its state changes it
 * plays that change once (a Bot that just finished celebrates with `done`), then settles. The
 * same rule as web's.
 */
export function useBotAvatarReaction(
  /** Which Bot this is; showing another Bot starts fresh instead of reacting. */
  botKey: string,
  state: BotAvatarState,
): { readonly pose: AvatarState; readonly reacting: boolean } {
  const [shown, setShown] = useState({ botKey, state });
  const [reactingTo, setReactingTo] = useState<AvatarState | null>(null);
  if (shown.botKey !== botKey) {
    setShown({ botKey, state });
    setReactingTo(null);
  } else if (shown.state !== state) {
    setShown({ botKey, state });
    setReactingTo(botAvatarReaction(shown.state, state));
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer ends the avatar's short live reaction to a state change
  useEffect(() => {
    if (reactingTo === null) return;
    const timer = setTimeout(() => setReactingTo(null), botLiveMomentMs(reactingTo));
    return () => clearTimeout(timer);
  }, [reactingTo]);
  return { pose: reactingTo === "done" ? "done" : state, reacting: reactingTo !== null };
}
