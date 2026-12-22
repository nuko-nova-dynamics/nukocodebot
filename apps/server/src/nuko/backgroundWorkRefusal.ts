/**
 * ClaudeBackgroundWorkBlocksQueryReplacementError's text, which the failed run keeps. A card
 * answer refused with it waits for the work to end (botChat/questions.ts); other messages ride
 * on the next turn as missed history.
 */
export const NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE =
  "Claude has background or scheduled work that this model or setting change would cancel. Wait for it to finish, or press Stop, then send the message again.";

/** Runs refused before the text changed keep the old one. */
const EARLIER_MESSAGE =
  "Claude is still running background agents or commands, and this model or setting change would end them. Wait for them to finish, or press Stop, then send the message again.";

export const nukoIsBackgroundWorkRefusal = (message: string | undefined) =>
  message === NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE || message === EARLIER_MESSAGE;
