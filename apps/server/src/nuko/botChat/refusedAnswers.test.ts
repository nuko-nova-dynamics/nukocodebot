import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2TurnItem,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import { nukoWithoutRefusedAnswers } from "./refusedAnswers.ts";

const threadId = ThreadId.make("bot-nico");

/** A run's user message and its failure, as turn start history holds them. */
const turn = (runId: string, messageId: MessageId): Array<OrchestrationV2TurnItem> => [
  { id: `item:${runId}:message`, type: "user_message", runId, messageId } as never,
  { id: `item:${runId}:error`, type: "error", runId } as never,
];

it.effect("leaves out only card answers whose turn ended before the provider took them", () =>
  Effect.gen(function* () {
    const runs = [
      // Refused on a usage limit: no provider turn.
      { id: "run-refused", status: "failed", messageId: nukoQuestionAnswerMessageId("q1", 0) },
      // Codex dropped the prompt it had reported taking.
      { id: "run-dropped", status: "interrupted", messageId: nukoQuestionAnswerMessageId("q2", 0) },
      // Removed from the queue before it ran.
      { id: "run-removed", status: "cancelled", messageId: nukoQuestionAnswerMessageId("q3", 0) },
      // Taken by the provider, then failed: the Bot has it.
      { id: "run-taken", status: "failed", messageId: nukoQuestionAnswerMessageId("q4", 0) },
      // Delivered.
      { id: "run-delivered", status: "completed", messageId: nukoQuestionAnswerMessageId("q5", 0) },
      // Julio's own message: the server's usual rules apply.
      { id: "run-message", status: "failed", messageId: MessageId.make("message:julio") },
    ];
    const providerTurns = [
      { runAttemptId: "attempt:run-dropped", promptDropped: true },
      { runAttemptId: "attempt:run-taken" },
      { runAttemptId: "attempt:run-delivered" },
    ];
    const projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords"> = {
      getThreadRecords: (_threadId, _fields, filter) =>
        Effect.succeed({
          runs: runs
            .filter((run) => filter?.runIds?.includes(RunId.make(run.id)) ?? true)
            .map((run) => ({
              id: RunId.make(run.id),
              status: run.status,
              activeAttemptId: run.id === "run-removed" ? null : `attempt:${run.id}`,
            })),
          providerTurns: providerTurns.filter(
            (providerTurn) =>
              filter?.providerTurnAttemptIds?.includes(
                RunAttemptId.make(providerTurn.runAttemptId),
              ) ?? true,
          ),
        } as never),
    };
    const items = runs.flatMap((run) => turn(run.id, run.messageId));
    const kept = yield* nukoWithoutRefusedAnswers(projectionStore, threadId, items);
    assert.deepStrictEqual(
      [...new Set(kept.map((item) => item.runId))],
      ["run-taken", "run-delivered", "run-message"],
    );
    // No card answer: nothing read.
    const ordinary = turn("run-message", MessageId.make("message:julio"));
    const unread: Pick<ProjectionStoreV2Shape, "getThreadRecords"> = {
      getThreadRecords: () => Effect.die("read for history without a card answer"),
    };
    assert.strictEqual(yield* nukoWithoutRefusedAnswers(unread, threadId, ordinary), ordinary);
  }),
);
