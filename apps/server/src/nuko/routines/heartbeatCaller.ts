import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type { McpThreadCaller } from "../../mcp/McpInvocationContext.ts";
import { heartbeatRunOwner } from "./routineStore.ts";

/**
 * Looks up the Bot whose heartbeat a thread runs, for its MCP credential. Optional, so a layer
 * built without a database (tests) treats every thread as ordinary.
 */
export const heartbeatOwnerCheck = Effect.gen(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  return (threadId: ThreadId): Effect.Effect<ThreadId | undefined> =>
    Option.isNone(sql)
      ? Effect.undefined
      : // The table may not exist yet on a server that never saved a routine.
        heartbeatRunOwner(sql.value, threadId).pipe(
          Effect.map((owner) => owner ?? undefined),
          Effect.orElseSucceed(() => undefined),
        );
});

/**
 * The Bot a read-only Bot tool answers for: the calling thread itself, or for a heartbeat run the
 * Bot that owns it. The handler still checks that this thread is a live Bot now.
 */
export const readingBotOf = (thread: McpThreadCaller | undefined): ThreadId | undefined =>
  thread === undefined || thread.subagent === true
    ? undefined
    : (thread.heartbeatOf ?? thread.threadId);
