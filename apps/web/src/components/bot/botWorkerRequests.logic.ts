import type { BotWorkerRequest } from "@t3tools/client-runtime/state/thread-requests";

/** At most this many answered worker requests keep their line in the chat. */
export const NUKO_WORKER_RECEIPTS_MAX = 5;

/** One worker request, across the worker's environment and thread. */
export function nukoWorkerRequestKey(request: BotWorkerRequest): string {
  return JSON.stringify([
    request.thread.environmentId,
    request.thread.threadId,
    request.approval.requestId,
  ]);
}

/**
 * The worker requests that stopped waiting since the last list, newest last, added to those
 * already settled: each leaves one line saying how it ended. A request waiting again drops its line.
 */
export function nukoSettledWorkerRequests(
  previous: ReadonlyArray<BotWorkerRequest>,
  current: ReadonlyArray<BotWorkerRequest>,
  settled: ReadonlyArray<BotWorkerRequest>,
): ReadonlyArray<BotWorkerRequest> {
  const waiting = new Set(current.map(nukoWorkerRequestKey));
  const kept = settled.filter((request) => !waiting.has(nukoWorkerRequestKey(request)));
  const known = new Set(kept.map(nukoWorkerRequestKey));
  const left = previous.filter((request) => {
    const key = nukoWorkerRequestKey(request);
    return !waiting.has(key) && !known.has(key);
  });
  return [...kept, ...left].slice(-NUKO_WORKER_RECEIPTS_MAX);
}
