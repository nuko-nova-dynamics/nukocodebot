import * as AsyncResult from "effect/reactivity/AsyncResult";

export type NukoPosterState = "idle" | "loading" | "ready" | "failed";

export function nukoPosterState(input: {
  readonly requested: boolean;
  readonly cached: boolean;
  readonly result: AsyncResult.AsyncResult<unknown, unknown>;
}): NukoPosterState {
  if (input.cached) return "ready";
  if (!input.requested) return "idle";
  if (AsyncResult.isFailure(input.result)) return "failed";
  if (!AsyncResult.isSuccess(input.result)) return "loading";
  return input.result.value === null ? "failed" : "ready";
}
