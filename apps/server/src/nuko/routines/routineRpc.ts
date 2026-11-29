import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  NUKO_ROUTINE_WS_METHODS,
  type RoutineListInput,
  RoutineError,
  type RoutineListResult,
  type RoutineDecideInput,
  type RoutineSaveInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as RoutineService from "./RoutineService.ts";

/** The WebSocket handlers for routines, for the session holding `scopes`. */
export const routineRpcHandlers = Effect.fn("RoutineRpc.handlers")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  // Optional, so servers and tests built without routines still serve every other RPC.
  const service = yield* Effect.serviceOption(RoutineService.RoutineService);
  const unavailable = new RoutineError({ message: "Routines are not available on this server." });
  // Webhook URLs start agents; like scheduled tasks, only operate-scoped sessions see them.
  const visible = (result: RoutineListResult): RoutineListResult =>
    scopes.includes(AuthOrchestrationOperateScope)
      ? result
      : {
          ...result,
          routines: result.routines.map(({ task: { webhook: _webhook, ...task }, ...routine }) => ({
            ...routine,
            task,
          })),
        };
  return {
    [NUKO_ROUTINE_WS_METHODS.routinesSubscribe]: (_input: RoutineListInput) =>
      Option.isNone(service)
        ? Stream.fail(unavailable)
        : service.value.subscribe().pipe(Stream.map(visible)),
    // The user saves from the Routines tab, so no frequency needs a second yes.
    [NUKO_ROUTINE_WS_METHODS.routinesSave]: (input: RoutineSaveInput) =>
      Option.isNone(service)
        ? Effect.fail(unavailable)
        : service.value.save(input, { kind: "user" }).pipe(Effect.map((routine) => ({ routine }))),
    [NUKO_ROUTINE_WS_METHODS.routinesDecide]: (input: RoutineDecideInput) =>
      Option.isNone(service)
        ? Effect.fail(unavailable)
        : service.value.decide(input).pipe(Effect.map((routine) => ({ routine }))),
  } as const;
});
