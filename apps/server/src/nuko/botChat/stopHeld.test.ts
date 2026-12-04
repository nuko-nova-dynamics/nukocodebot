import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import { nukoAnswersHeldByStop } from "./stopHeld.ts";

const threadId = ThreadId.make("bot-nico");
const at = (ms: number) => DateTime.makeUnsafe(ms);

/** A Bot thread whose interrupt requests a test lists: when each started, and what it says. */
const thread = (stops: ReadonlyArray<{ readonly at: number; readonly message: string }>) =>
  ({
    getThreadRecords: () =>
      Effect.succeed({
        turnItems: stops.map((stop) => ({
          type: "run_interrupt_request",
          status: "completed",
          startedAt: at(stop.at),
          message: stop.message,
        })),
      } as never),
  }) satisfies Pick<ProjectionStoreV2Shape, "getThreadRecords">;

const answer = (questionId: string, createdAt: number) => ({
  id: nukoQuestionAnswerMessageId(questionId, 0),
  createdAt: at(createdAt),
});

// A Codex review found an agent's interrupt, which holds nothing, read as Julio's Stop.
it.effect("holds a card answer for Julio's Stop, not for an agent's interrupt", () =>
  Effect.gen(function* () {
    const early = answer("early", 1_000);
    const late = answer("late", 3_000);
    const message = { id: MessageId.make("message:julio"), createdAt: at(1_000) };
    const messages = [early, late, message];
    // An agent interrupted a turn after both answers queued: nothing is held for Julio.
    assert.deepStrictEqual(
      [
        ...(yield* nukoAnswersHeldByStop(
          thread([{ at: 4_000, message: "Stopped by an agent: the deploy finished" }]),
          threadId,
          messages,
        )),
      ],
      [],
    );
    // Julio pressed Stop between them: only the answer queued before it is his to send again.
    assert.deepStrictEqual(
      [
        ...(yield* nukoAnswersHeldByStop(
          thread([{ at: 2_000, message: "Stopped by user" }]),
          threadId,
          messages,
        )),
      ],
      [early.id],
    );
  }),
);
