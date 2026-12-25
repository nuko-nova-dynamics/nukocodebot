import type { NukoApprovalQuestion } from "@t3tools/contracts/nuko";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

// Every change to a Bot's approval questions reads the list and writes it back whole. One lock in
// this server keeps two changes at once (two asks, an ask and a clean-up) from losing either, and
// lets an approval that ends read the questions only after an ask being saved.
const lock = Semaphore.makeUnsafe(1);

type AskedRequest = Pick<NukoApprovalQuestion, "environmentId" | "threadId" | "requestId">;

export const nukoAsksAbout = (request: AskedRequest) => (question: AskedRequest) =>
  question.environmentId === request.environmentId &&
  question.threadId === request.threadId &&
  question.requestId === request.requestId;

export const nukoReadApprovalQuestions = lock.withPermits(1);

/**
 * Reads a Bot's open questions, applies `change`, and writes the result when it differs, all under
 * one lock. Returns the list it left.
 */
export const nukoChangeApprovalQuestions = <E1, R1, E2, R2>(
  read: Effect.Effect<ReadonlyArray<NukoApprovalQuestion>, E1, R1>,
  write: (questions: ReadonlyArray<NukoApprovalQuestion>) => Effect.Effect<unknown, E2, R2>,
  change: (questions: ReadonlyArray<NukoApprovalQuestion>) => ReadonlyArray<NukoApprovalQuestion>,
) =>
  lock.withPermits(1)(
    Effect.gen(function* () {
      const before = yield* read;
      const after = change(before);
      const same =
        after.length === before.length &&
        after.every(
          (question, index) =>
            question.threadId === before[index]!.threadId &&
            question.requestId === before[index]!.requestId &&
            question.question === before[index]!.question,
        );
      if (!same) yield* write(after);
      return after;
    }),
  );
