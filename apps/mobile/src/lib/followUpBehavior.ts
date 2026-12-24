import type {
  ActiveTurnComposerAction,
  ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";

export type FollowUpBehavior = Extract<ActiveTurnComposerAction, "queue" | "steer">;

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

/** nuko: "Queue" only when the user picked it. A turn that is starting takes the rest once it runs. */
export const nukoFollowUpDispatchMode = (action: ComposerDispatchMode, turnIsStarting: boolean) => {
  if (turnIsStarting) return action === "queue" ? "queue" : "auto";
  return action === "auto" ? null : action;
};
