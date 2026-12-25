import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

const MOST_HELD = 200;
const heldUntilDecided = new Map<string, Effect.Effect<unknown>>();

export const holdUntilDecided = (messageId: MessageId, record: Effect.Effect<unknown>): void => {
  heldUntilDecided.set(messageId, record);
  const oldest = heldUntilDecided.keys().next().value;
  if (heldUntilDecided.size > MOST_HELD && oldest !== undefined) heldUntilDecided.delete(oldest);
};

export const takeHeld = (messageId: MessageId): Effect.Effect<unknown> => {
  const held = heldUntilDecided.get(messageId) ?? Effect.void;
  heldUntilDecided.delete(messageId);
  return held;
};

export const isHeld = (messageId: string): boolean => heldUntilDecided.has(messageId);

export const dropHeld = (messageId: string): void => {
  heldUntilDecided.delete(messageId);
};
