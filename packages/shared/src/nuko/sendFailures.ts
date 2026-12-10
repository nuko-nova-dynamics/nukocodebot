type Listener = (threadId: string) => void;

const listeners = new Set<Listener>();

/** Tells whoever listens that a message the person sent to `threadId` failed to send. */
export function nukoReportSendFailed(threadId: string): void {
  for (const listener of listeners) listener(threadId);
}

/** Calls `listener` with the thread's id each time a send to it fails; returns the unsubscribe. */
export function onNukoSendFailed(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
