import type { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";

// Refusals the client guard made itself, before sending anything. A refusal the host sent is
// never in here, so it always stays a real "no".
const refusedByGuard = new WeakSet<object>();

/** Marks a refusal the client guard made on its own. Returns the error. */
export function noteGuardDenial<E extends EnvironmentAuthorizationError>(error: E): E {
  refusedByGuard.add(error);
  return error;
}

/** Whether `error` is a refusal the client guard made on its own. */
export function deniedByGuard(error: unknown): boolean {
  return typeof error === "object" && error !== null && refusedByGuard.has(error);
}
