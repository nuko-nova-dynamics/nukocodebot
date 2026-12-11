import type { RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";

// The worker requests the user approved with "Always allow next time" whose Allow rule is saved
// (now or already), so an answered request's line says it is allowed from now on. In memory only.
const allowed = new Set<string>();
const listeners = new Set<() => void>();

function keyOf(worker: ScopedThreadRef, requestId: RuntimeRequestId | string): string {
  return JSON.stringify([worker.environmentId, worker.threadId, requestId]);
}

export function nukoMarkAllowedByRule(worker: ScopedThreadRef, requestId: RuntimeRequestId): void {
  const key = keyOf(worker, requestId);
  if (allowed.has(key)) return;
  allowed.add(key);
  for (const listener of listeners) listener();
}

export function nukoAllowedByRule(
  worker: ScopedThreadRef,
  requestId: RuntimeRequestId | string,
): boolean {
  return allowed.has(keyOf(worker, requestId));
}

export function subscribeNukoAllowedByRule(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
