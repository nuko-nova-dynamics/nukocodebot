import type { RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";

/**
 * Whether Nuko continues this run in a new one after a restart, a provider exit or a failed
 * continuation start cut it: `none` when no continuation was planned, `pending` while it is still
 * to run, `settled` once it ran or gave up. A cut run settles before its continuation exists.
 */
export const restartContinuationState = Effect.fn("Nuko.restartContinuationState")(function* (
  runId: RunId,
) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const effect = yield* outbox.get(`effect:restart-continuation:${runId}`);
  if (Option.isNone(effect)) return "none" as const;
  const { status } = effect.value;
  return status === "pending" || status === "running" ? ("pending" as const) : ("settled" as const);
});
