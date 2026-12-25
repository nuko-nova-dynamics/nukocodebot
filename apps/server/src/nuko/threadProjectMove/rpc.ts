import {
  NUKO_THREAD_MOVE_WS_METHODS,
  type ThreadMoveToProjectInput,
} from "@t3tools/contracts/nuko/threadMove";
import * as Effect from "effect/Effect";

import { makeThreadProjectMove } from "./service.ts";

export const threadMoveRpcHandlers = makeThreadProjectMove.pipe(
  Effect.map(({ move }) => ({
    [NUKO_THREAD_MOVE_WS_METHODS.threadsMoveToProject]: (input: ThreadMoveToProjectInput) =>
      move(input),
  })),
);
