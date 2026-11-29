import { assert, it } from "@effect/vitest";
import { type NukoApprovalQuestion, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { nukoChangeApprovalQuestions } from "./approvalQuestions.ts";

const question = (requestId: string): NukoApprovalQuestion => ({
  threadId: ThreadId.make("thread:worker"),
  requestId: RuntimeRequestId.make(requestId),
  question: `Allow ${requestId}? Yes / No`,
  askedAt: "2026-11-28T10:00:00.000Z",
});

it.effect("keeps both of two questions asked at once", () =>
  Effect.gen(function* () {
    let stored: ReadonlyArray<NukoApprovalQuestion> = [];
    // The read yields, as a projection read does, so unlocked changes would both read [].
    const read = Effect.yieldNow.pipe(Effect.map(() => stored));
    const write = (next: ReadonlyArray<NukoApprovalQuestion>) =>
      Effect.yieldNow.pipe(Effect.map(() => (stored = next)));
    yield* Effect.forEach(
      ["request-a", "request-b"],
      (id) => nukoChangeApprovalQuestions(read, write, (open) => [...open, question(id)]),
      { concurrency: "unbounded" },
    );
    assert.deepEqual(
      stored.map((open) => open.requestId),
      ["request-a", "request-b"],
    );
  }),
);
