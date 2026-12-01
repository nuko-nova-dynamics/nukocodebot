import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";

/**
 * The caller's active run and whether Julio typed every message that started it. The MCP scope
 * names no run, so this is read when the call starts, while its own run is the active one.
 */
export const nukoCallerTurn = Effect.fn("Nuko.callerTurn")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const runId = shell?.activeRunId ?? null;
  if (runId === null) return { runId, byJulio: false, someByJulio: false, julioMessageId: null };
  const { messages } = yield* threads
    .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId], messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  const julio = messages.filter(nukoIsJulioMessage);
  const byJulio = messages.length > 0 && julio.length === messages.length;
  return {
    runId,
    byJulio,
    /** At least one message, though maybe not all, is Julio's. */
    someByJulio: julio.length > 0,
    /** When Julio started the turn: his latest message in it. */
    julioMessageId: byJulio ? (julio.at(-1)?.id ?? null) : null,
  };
});
