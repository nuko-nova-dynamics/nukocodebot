import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import { nukoWithoutRefusedAnswers } from "./refusedAnswers.ts";

const threadId = ThreadId.make("bot-nico");
const attempt = (runId: string, attemptOrdinal: number) =>
  IdAllocator.derive.runAttempt({ runId: RunId.make(runId), attemptOrdinal });
/** An attempt ID a database kept from before upstream changed how attempt IDs are derived. */
const legacyAttempt = (runId: string, attemptOrdinal: number) =>
  RunAttemptId.make(`run-attempt:run:${runId}:attempt:${attemptOrdinal}`);

type AttemptMeta = Pick<AttemptSpec, "providerThreadId" | "nativeThreadId" | "reason"> & {
  readonly ordinal?: number;
};

interface Run {
  readonly id: string;
  readonly status: string;
  readonly activeAttempt: number | null;
  /** The cut run this one continues (the backup model, a model switch, Resume). */
  readonly continues?: string;
  /** Its attempts were stored before upstream's attempt ID change. */
  readonly legacyAttempts?: true;
  readonly providerThreadId?: string;
  readonly attempts?: ReadonlyArray<AttemptMeta>;
}

interface AttemptSpec {
  readonly id: RunAttemptId;
  readonly providerThreadId?: string;
  readonly nativeThreadId?: string;
  readonly reason?: string;
  readonly promptDropped?: true;
}

/** History and the records behind it: runs, their attempts and the provider turns that kept one. */
const world = (
  runs: ReadonlyArray<Run>,
  keptAttempts: ReadonlyArray<RunAttemptId | AttemptSpec>,
) => {
  const keptSpecs = keptAttempts.map((candidate): AttemptSpec =>
    typeof candidate === "string" ? { id: candidate } : candidate,
  );
  const specById = new Map(keptSpecs.map((spec) => [String(spec.id), spec]));
  const attemptOf = (run: Run, ordinal: number) =>
    run.legacyAttempts ? legacyAttempt(run.id, ordinal) : attempt(run.id, ordinal);
  const stored = runs.flatMap((run) =>
    Array.from({ length: run.activeAttempt ?? 0 }, (_, index) => {
      const ordinal = index + 1;
      const id = attemptOf(run, ordinal);
      const spec = specById.get(String(id));
      const runAttempt = run.attempts?.find((attempt) => (attempt.ordinal ?? 1) === ordinal);
      return {
        id,
        runId: RunId.make(run.id),
        attemptOrdinal: ordinal,
        ...((spec?.providerThreadId ?? runAttempt?.providerThreadId) === undefined
          ? {}
          : {
              providerThreadId: ProviderThreadId.make(
                (spec?.providerThreadId ?? runAttempt?.providerThreadId)!,
              ),
            }),
        ...((spec?.nativeThreadId ?? runAttempt?.nativeThreadId) === undefined
          ? {}
          : { nativeThreadId: spec?.nativeThreadId ?? runAttempt?.nativeThreadId }),
        ...((spec?.reason ?? runAttempt?.reason) === undefined
          ? {}
          : { reason: spec?.reason ?? runAttempt?.reason }),
      };
    }),
  );
  const projected = runs.map((run) => ({
    id: RunId.make(run.id),
    status: run.status,
    activeAttemptId: run.activeAttempt === null ? null : attemptOf(run, run.activeAttempt),
    manualContinuationOfRunId: run.continues === undefined ? undefined : RunId.make(run.continues),
    ...(run.providerThreadId === undefined
      ? {}
      : { providerThreadId: ProviderThreadId.make(run.providerThreadId) }),
  }));
  const projectionStore: Pick<
    ProjectionStoreV2Shape,
    "getThreadRecords" | "findFirstManualContinuation"
  > = {
    findFirstManualContinuation: (_threadId, runId) =>
      Effect.succeed(projected.find((run) => run.manualContinuationOfRunId === runId) as never),
    getThreadRecords: (_threadId, _fields, filter) =>
      Effect.succeed({
        runs: projected.filter((run) => filter?.runIds?.includes(run.id) ?? true),
        attempts: stored.filter(
          (row) =>
            (filter?.attemptIds?.includes(row.id) ?? true) &&
            (filter?.attemptRunIds?.includes(row.runId) ?? true),
        ),
        providerTurns: keptSpecs
          .filter((spec) => filter?.providerTurnAttemptIds?.includes(spec.id) ?? true)
          .map((spec) => ({
            runAttemptId: spec.id,
            ...(spec.providerThreadId === undefined
              ? {}
              : { providerThreadId: ProviderThreadId.make(spec.providerThreadId) }),
            ...(spec.nativeThreadId === undefined
              ? {}
              : {
                  nativeThreadRef: {
                    driver: "codex",
                    nativeId: spec.nativeThreadId,
                    strength: "strong",
                  },
                }),
            ...(spec.promptDropped === true ? { promptDropped: true } : {}),
          })),
      } as never),
  };
  return projectionStore;
};

const message = (
  id: string,
  runId: string,
  messageId: MessageId,
  fields: Record<string, unknown> = {},
): OrchestrationV2TurnItem =>
  ({ id, type: "user_message", runId, messageId, status: "completed", ...fields }) as never;
const error = (runId: string): OrchestrationV2TurnItem =>
  ({ id: `error:${runId}`, type: "error", runId }) as never;
const answer = (questionId: string) => nukoQuestionAnswerMessageId(questionId, 0);

it.effect("leaves out a card answer no provider took, and nothing else of its run", () =>
  Effect.gen(function* () {
    const records = world(
      [
        // Refused on a usage limit: no provider turn.
        { id: "run-refused", status: "failed", activeAttempt: 1 },
        // Removed from the queue before it ran.
        { id: "run-removed", status: "cancelled", activeAttempt: null },
        // Codex dropped the prompt it had reported taking (no kept turn).
        { id: "run-dropped", status: "interrupted", activeAttempt: 1 },
        // Taken by the provider, then failed: the Bot has it.
        { id: "run-taken", status: "failed", activeAttempt: 1 },
        { id: "run-delivered", status: "completed", activeAttempt: 1 },
        // Alex's own message: the server's usual rules apply.
        { id: "run-message", status: "failed", activeAttempt: 1 },
      ],
      [attempt("run-taken", 1), attempt("run-delivered", 1)],
    );
    const items = [
      message("answer:refused", "run-refused", answer("q1")),
      error("run-refused"),
      message("answer:removed", "run-removed", answer("q2")),
      message("answer:dropped", "run-dropped", answer("q3")),
      message("answer:taken", "run-taken", answer("q4")),
      message("answer:delivered", "run-delivered", answer("q5")),
      message("message:owner", "run-message", MessageId.make("message:owner")),
    ];
    const kept = yield* nukoWithoutRefusedAnswers(records, threadId, items);
    assert.deepStrictEqual(
      kept.map((item) => item.id),
      ["error:run-refused", "answer:taken", "answer:delivered", "message:owner"],
    );
    // No card answer: nothing read.
    const ordinary = [message("message:owner", "run-message", MessageId.make("message:owner"))];
    const unread: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "findFirstManualContinuation"> =
      {
        getThreadRecords: () => Effect.die("read for history without a card answer"),
        findFirstManualContinuation: () => Effect.die("lookup for history without a card answer"),
      };
    assert.strictEqual(yield* nukoWithoutRefusedAnswers(unread, threadId, ordinary), ordinary);
  }),
);

// Codex round 10 on the rework: Alex promoted the queued answer to steer and pressed Stop before
// the provider read it; its run's own prompt was taken, so the answer stayed in history.
it.effect("leaves out a steered answer the provider never read", () =>
  Effect.gen(function* () {
    const records = world(
      [{ id: "run-busy", status: "completed", activeAttempt: 1 }],
      [attempt("run-busy", 1)],
    );
    const steer = { inputIntent: "promoted_queued_to_steer" };
    const items = [
      message("prompt:busy", "run-busy", MessageId.make("message:busy")),
      message("answer:dropped-steer", "run-busy", answer("q1"), { ...steer, status: "cancelled" }),
      message("answer:read-steer", "run-busy", answer("q2"), { ...steer, status: "completed" }),
    ];
    const kept = yield* nukoWithoutRefusedAnswers(records, threadId, items);
    assert.deepStrictEqual(
      kept.map((item) => item.id),
      ["prompt:busy", "answer:read-steer"],
    );
  }),
);

// Codex round 10 on the rework: a restart adds an attempt to the run; when the provider refused
// it, the answer the first attempt took, and the run's output, left history.
it.effect("keeps an answer the first attempt took when the restart's attempt was refused", () =>
  Effect.gen(function* () {
    const records = world(
      [{ id: "run-restarted", status: "failed", activeAttempt: 2 }],
      [attempt("run-restarted", 1)],
    );
    const items = [
      message("answer:restarted", "run-restarted", answer("q1")),
      { id: "output:restarted", type: "assistant_message", runId: "run-restarted" } as never,
      message("restart:owner", "run-restarted", MessageId.make("message:restart"), {
        inputIntent: "steer",
        status: "failed",
      }),
    ];
    const kept = yield* nukoWithoutRefusedAnswers(records, threadId, items);
    assert.deepStrictEqual(
      kept.map((item) => item.id),
      ["answer:restarted", "output:restarted", "restart:owner"],
    );
  }),
);

// Upstream changed how attempt IDs are derived, so a database from before it holds IDs a
// derivation no longer produces; the answer its first attempt took still counts.
it.effect("keeps an answer the first attempt took when the attempts predate the ID change", () =>
  Effect.gen(function* () {
    const records = world(
      [{ id: "run-restarted", status: "failed", activeAttempt: 2, legacyAttempts: true }],
      [legacyAttempt("run-restarted", 1)],
    );
    const items = [message("answer:restarted", "run-restarted", answer("q1"))];
    const kept = yield* nukoWithoutRefusedAnswers(records, threadId, items);
    assert.deepStrictEqual(
      kept.map((item) => item.id),
      ["answer:restarted"],
    );
  }),
);

// The card followed the run that continued a cut answer turn; rebuilt history did not, and the
// continuation's own message has no text, so a fresh session lost an answer the card called
// delivered.
const continued = () =>
  world(
    [
      // Cut before a provider took it, then carried by the backup model's continuation.
      { id: "run-cut", status: "failed", activeAttempt: 1 },
      { id: "run-backup", status: "completed", activeAttempt: 1, continues: "run-cut" },
      // Cut, and Resume is still starting: it sends the answer as its own prompt.
      { id: "run-cut-2", status: "interrupted", activeAttempt: 1 },
      { id: "run-resume", status: "starting", activeAttempt: 1, continues: "run-cut-2" },
      // Cut, and the run continuing it was cut too before a provider took it.
      { id: "run-cut-3", status: "failed", activeAttempt: 1 },
      { id: "run-cut-again", status: "failed", activeAttempt: 1, continues: "run-cut-3" },
    ],
    [attempt("run-backup", 1)],
  );
const continuedItems = [
  message("item-carried", "run-cut", answer("carried")),
  message("item-starting", "run-cut-2", answer("starting")),
  message("item-lost", "run-cut-3", answer("lost")),
];

it.effect("keeps an answer a continuing run took, for a session that lacks the thread", () =>
  Effect.gen(function* () {
    const kept = yield* nukoWithoutRefusedAnswers(continued(), threadId, continuedItems);
    assert.deepStrictEqual(
      kept.map((item) => item.id),
      ["item-carried"],
    );
  }),
);

// Codex on the first version of this fix: the session that ran the continuation already got the
// answer as that turn's prompt, and its next turn's missed input handed it over again.
it.effect("leaves a carried answer out of the missed input of the session that ran it", () =>
  Effect.gen(function* () {
    const kept = yield* nukoWithoutRefusedAnswers(continued(), threadId, continuedItems, {
      sameSession: true,
    });
    assert.deepStrictEqual(kept, []);
  }),
);

it.effect("keeps a waiting answer when the run carrying it restarts on another provider", () =>
  Effect.gen(function* () {
    const records = world(
      [
        { id: "run-cut", status: "interrupted", activeAttempt: 1 },
        { id: "run-continue", status: "running", activeAttempt: 1, continues: "run-cut" },
      ],
      [],
    );
    const items = [message("item-waiting", "run-cut", answer("waiting"))];
    const dropped = yield* nukoWithoutRefusedAnswers(records, threadId, items);
    assert.deepStrictEqual(dropped, []);
    const kept = yield* nukoWithoutRefusedAnswers(records, threadId, items, {
      restartedRunId: RunId.make("run-continue"),
      targetSession: { providerThreadId: ProviderThreadId.make("other-provider-thread") },
    });
    assert.deepStrictEqual(
      kept.map((item) => item.id),
      ["item-waiting"],
    );
  }),
);

it.effect("leaves a carried answer out of history for the provider session that took it", () =>
  Effect.gen(function* () {
    const claude = {
      providerThreadId: ProviderThreadId.make("thread-claude"),
      nativeThreadId: "native-claude",
    };
    const codex = {
      providerThreadId: ProviderThreadId.make("thread-codex"),
      nativeThreadId: "native-codex",
    };
    const records = world(
      [
        { id: "run-cut", status: "failed", activeAttempt: 1 },
        {
          id: "run-continue",
          status: "completed",
          activeAttempt: 2,
          continues: "run-cut",
          providerThreadId: String(codex.providerThreadId),
          attempts: [
            { ordinal: 1, ...claude, reason: "initial" },
            { ordinal: 2, ...codex, reason: "steering_restart" },
          ],
        },
      ],
      [
        { id: attempt("run-continue", 1), ...claude, reason: "initial" },
        { id: attempt("run-continue", 2), ...codex, reason: "steering_restart" },
      ],
    );
    const items = [message("item-carried", "run-cut", answer("carried"))];
    const repeated = yield* nukoWithoutRefusedAnswers(records, threadId, items, {
      targetSession: claude,
    });
    assert.deepStrictEqual(repeated, []);
    const fresh = yield* nukoWithoutRefusedAnswers(records, threadId, items, {
      targetSession: { ...claude, nativeThreadId: "native-claude-fresh" },
    });
    assert.deepStrictEqual(
      fresh.map((item) => item.id),
      ["item-carried"],
    );
    const other = yield* nukoWithoutRefusedAnswers(records, threadId, items, {
      targetSession: codex,
    });
    assert.deepStrictEqual(
      other.map((item) => item.id),
      ["item-carried"],
    );
  }),
);

it.effect(
  "keeps a carried answer for a fresh session when the attempt alone has the native id",
  () =>
    Effect.gen(function* () {
      const records = world(
        [
          { id: "run-cut", status: "failed", activeAttempt: 1 },
          {
            id: "run-continue",
            status: "completed",
            activeAttempt: 1,
            continues: "run-cut",
            providerThreadId: "thread-claude",
            attempts: [
              {
                ordinal: 1,
                providerThreadId: "thread-claude",
                nativeThreadId: "native-claude",
              },
            ],
          },
        ],
        [{ id: attempt("run-continue", 1), providerThreadId: "thread-claude" }],
      );
      const items = [message("item-carried", "run-cut", answer("carried"))];
      const repeated = yield* nukoWithoutRefusedAnswers(records, threadId, items, {
        targetSession: {
          providerThreadId: ProviderThreadId.make("thread-claude"),
          nativeThreadId: "native-claude",
        },
      });
      assert.deepStrictEqual(repeated, []);
      const fresh = yield* nukoWithoutRefusedAnswers(records, threadId, items, {
        targetSession: {
          providerThreadId: ProviderThreadId.make("thread-claude"),
          nativeThreadId: "native-claude-fresh",
        },
      });
      assert.deepStrictEqual(
        fresh.map((item) => item.id),
        ["item-carried"],
      );
    }),
);
