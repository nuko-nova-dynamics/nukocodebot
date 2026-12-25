import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { isRoutineRunThread } from "./routineStore.ts";

/**
 * Whether a thread is a routine's worker, for code that alerts the user about threads. A routine
 * run never alerts on its own: only its Bot tells the user. Optional, so a layer built without a
 * database (tests) treats every thread as ordinary.
 */
export const routineRunCheck = Effect.gen(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  return (threadId: ThreadId) =>
    Option.isNone(sql)
      ? Effect.succeed(false)
      : // The table may not exist yet on a server that never saved a routine.
        isRoutineRunThread(sql.value, threadId).pipe(Effect.orElseSucceed(() => false));
});
