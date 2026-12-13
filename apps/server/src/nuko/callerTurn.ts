import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoAttestedTurn, nukoCallerRunFor } from "./botTurnNote.ts";

const UNATTESTED = {
  runId: null,
  byJulio: false,
  startedByJulio: false,
  someByJulio: false,
  julioMessageId: null,
};

/**
 * The run the caller's call arrived in and whether it is the owner's turn: his own message started it
 * and he typed every message in it. The one rule for every tool that acts only in the owner's turn, by
 * the same attestation as the Bot's turn note. A call that straddled a turn change has no run.
 */
export const nukoCallerTurn = Effect.fn("Nuko.callerTurn")(function* (
  threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords"
  >,
  threadId: ThreadId,
) {
  const run = yield* nukoCallerRunFor(threads, threadId);
  const turn = run === null ? undefined : yield* nukoAttestedTurn(threads, threadId, run);
  if (turn === undefined) return UNATTESTED;
  return {
    runId: turn.runId,
    byJulio: turn.byJulio,
    /** the owner's own message started the run, before the call, whoever steered it since. */
    startedByJulio: turn.starter !== undefined,
    /** At least one message, though maybe not all, is the owner's. */
    someByJulio: turn.someByJulio,
    /** When the owner started the turn: his latest message in it. */
    julioMessageId: turn.julioMessageId,
  };
});
