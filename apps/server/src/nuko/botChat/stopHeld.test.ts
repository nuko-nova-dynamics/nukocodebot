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
const thread = (
  stops: ReadonlyArray<{
    readonly at: number;
    readonly message: string;
    readonly status?: "cancelled";
  }>,
) =>
  ({
    getThreadRecords: () =>
      Effect.succeed({
        turnItems: stops.map((stop) => ({
          type: "run_interrupt_request",
          status: stop.status ?? "completed",
          startedAt: at(stop.at),
          message: stop.message,
        })),
      } as never),
  }) satisfies Pick<ProjectionStoreV2Shape, "getThreadRecords">;

const early = { id: nukoQuestionAnswerMessageId("early", 0), createdAt: at(1_000) };
const late = { id: nukoQuestionAnswerMessageId("late", 0), createdAt: at(3_000) };
const ordinary = { id: MessageId.make("message:julio"), createdAt: at(1_000) };
const messages = [early, late, ordinary];

const held = (stops: Parameters<typeof thread>[0]) =>
  nukoAnswersHeldByStop(thread(stops), threadId, messages).pipe(Effect.map((ids) => [...ids]));

it.effect("holds the card answers queued before a Stop, and no other message", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* held([]), []);
    assert.deepStrictEqual(yield* held([{ at: 2_000, message: "Stopped by user" }]), [early.id]);
    assert.deepStrictEqual(yield* held([{ at: 500, message: "Stopped by user" }]), []);
    // A retry of the stopped run cancels its Stop.
    assert.deepStrictEqual(
      yield* held([{ at: 2_000, message: "Stopped by user", status: "cancelled" }]),
      [],
    );
  }),
);

// Codex round 27: an agent's interrupt of the run Julio stopped overwrote his Stop's record, and
// a rule that skipped agents' interrupts then released the answer his Stop held.
it.effect("keeps holding when an agent's interrupt overwrites the record of Julio's Stop", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      yield* held([{ at: 2_500, message: "Stopped by an agent: the deploy finished" }]),
      [early.id],
    );
  }),
);
