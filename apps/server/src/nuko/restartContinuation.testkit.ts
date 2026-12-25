import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";

/** Restart recovery's continuation plans in this test's database, usable inside any service. */
export const restartContinuations = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2.pipe(
    Effect.provide(EffectOutbox.layer),
    Effect.provideService(SqlClient.SqlClient, yield* SqlClient.SqlClient),
  );
  return {
    /** Restart recovery cut `runId` and plans to continue it in a new run. */
    plan: (threadId: ThreadId, runId: RunId) =>
      outbox.enqueue([
        {
          id: `effect:restart-continuation:${runId}`,
          commandId: CommandId.make(`command:test-restart:${runId}`),
          threadId,
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount: 1 },
        },
      ]),
    /** The continuation the effect worker would run next, if any is waiting. */
    next: outbox.claimNext({ workerId: "test" }),
    /** The planned continuation ran: it continued the run, or gave up. */
    settle: outbox.claimNext({ workerId: "test" }).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.die("no continuation to settle"),
          onSome: (effect) => outbox.succeed({ effectId: effect.id, workerId: "test" }),
        }),
      ),
    ),
  };
});
