import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { botDecidesOffTheRecord } from "./switch.ts";

export const OFF_THE_RECORD_TOOL = "t3_bot_off_the_record";

const offeredTo = new Set<string>();
const workersTheOwnerWroteTo = new Set<string>();
let announceToolsChanged: Effect.Effect<void> = Effect.void;

export const setOffTheRecordAnnouncer = (announce: Effect.Effect<void>): void => {
  announceToolsChanged = announce;
};

export const noteOffTheRecordOffered = (threadId: ThreadId): void => {
  offeredTo.add(threadId);
};

export const noteOffTheRecordListing = (
  thread: Parameters<typeof mayDecideOffTheRecord>[0] | undefined,
  target: string,
): void => {
  if (target === OFF_THE_RECORD_TOOL && thread !== undefined && mayDecideOffTheRecord(thread))
    noteOffTheRecordOffered(thread.threadId);
};

export const couldDecideOffTheRecord = (threadId: ThreadId): boolean => offeredTo.has(threadId);

export const mayDecideOffTheRecord = (thread: {
  readonly threadId: ThreadId;
  readonly bot?: boolean;
  readonly subagent?: boolean;
}): boolean =>
  botDecidesOffTheRecord() &&
  thread.subagent !== true &&
  (thread.bot === true || workersTheOwnerWroteTo.has(thread.threadId));

export const offerOffTheRecordToWorker = Effect.fn("Nuko.offerOffTheRecordToWorker")(function* (
  threadId: ThreadId,
) {
  if (!botDecidesOffTheRecord() || workersTheOwnerWroteTo.has(threadId)) return;
  workersTheOwnerWroteTo.add(threadId);
  yield* announceToolsChanged;
});

export const resetOffTheRecordOffersForTest = (): void => {
  offeredTo.clear();
  workersTheOwnerWroteTo.clear();
};
