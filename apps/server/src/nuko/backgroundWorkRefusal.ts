/**
 * ClaudeBackgroundWorkBlocksQueryReplacementError's text, which the failed run keeps. A card
 * answer refused with it waits for the work to end (botChat/questions.ts); other messages ride
 * on the next turn as missed history.
 */
export const NUKO_BACKGROUND_WORK_REFUSAL_MESSAGE =
  "Claude is still running background agents or commands, and this model or setting change would end them. Wait for them to finish, or press Stop, then send the message again.";
