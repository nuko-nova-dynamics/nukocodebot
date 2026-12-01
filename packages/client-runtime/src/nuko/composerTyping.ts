type Listener = (threadId: string) => void;

const listeners = new Set<Listener>();

/** The composer tells a Bot's presence row that the user is typing to it. */
export function nukoNotifyComposerTyping(threadId: string | null) {
  if (threadId === null) return;
  for (const listener of listeners) listener(threadId);
}

export function nukoOnComposerTyping(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
