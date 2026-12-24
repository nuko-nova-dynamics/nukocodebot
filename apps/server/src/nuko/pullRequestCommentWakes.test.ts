import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { nukoCommentsForRunningWorker } from "./pullRequestCommentWakes.ts";

const WORKER_ID = ThreadId.make("thread:worker-pr-1");
const WAKE_MESSAGE_ID = MessageId.make("message:pr-watch:101");
const OCCURRED_AT = "2026-12-09T12:00:00.000Z";

const makePrWakeEvent = (
  overrides: Partial<Extract<MilestoneEvent, { type: "pr.watch_wake" }>> = {},
): Extract<MilestoneEvent, { type: "pr.watch_wake" }> => ({
  id: MilestoneId.make(`pr.watch_wake:${WAKE_MESSAGE_ID}`),
  type: "pr.watch_wake",
  occurredAt: OCCURRED_AT,
  projectId: null,
  parentThreadId: null,
  isSubagentChild: false,
  actor: { type: "system", label: "pull request watch" },
  threadId: WORKER_ID,
  pullRequests: [{ host: "github.com", repository: "acme/app", number: 506 }],
  outcome: "updated",
  summary: "#506: new comments",
  watchEnded: false,
  ...overrides,
});

const makeRun = (
  id: string,
  userMessageId: MessageId,
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted",
  startedAt: string | null,
  completedAt: string | null,
) => ({
  id: RunId.make(id),
  threadId: WORKER_ID,
  ordinal: 1,
  status,
  providerInstanceId: ProviderInstanceId.make("codex"),
  userMessageId,
  startedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
  completedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
});

const liveWatchedThread = (overrides: Record<string, unknown> = {}) => ({
  id: WORKER_ID,
  deletedAt: null,
  archivedAt: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [{ taskId: "pull-request-watch:acme/app#506", kind: "monitor" as const }],
  pullRequests: [
    {
      host: "github.com",
      repository: "acme/app",
      number: 506,
      url: "https://github.com/acme/app/pull/506",
      source: "created" as const,
      linkedAt: "2026-12-09T10:00:00.000Z",
      watch: { startedAt: "2026-12-09T10:00:00.000Z" },
      snapshot: {
        state: "open" as const,
        title: "Fix cache",
        headBranch: "fix-cache",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-12-09T11:55:00.000Z",
        syncedAt: "2026-12-09T11:55:00.000Z",
        reviewDecision: null,
        checksState: "passing" as const,
        mergeability: "clean" as const,
      },
      stack: null,
    },
  ],
  ...overrides,
});

const makeProjections = (opts: {
  readonly runs?: ReadonlyArray<ReturnType<typeof makeRun>>;
  readonly messages?: ReadonlyArray<{ readonly id: MessageId; readonly text: string }>;
  readonly thread?: ReturnType<typeof liveWatchedThread> | null;
}) => ({
  findThread: () => Effect.succeed((opts.thread ?? null) as never),
  getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
    Effect.succeed(
      (fields.includes("messages")
        ? { messages: opts.messages ?? [] }
        : { runs: opts.runs ?? [] }) as never,
    ),
});

describe("nukoCommentsForRunningWorker", () => {
  it.effect(
    "suppresses parallel parent-Bot wake when a live watched idle worker is queued/waking to handle comments-only pr.watch_wake",
    () =>
      Effect.gen(function* () {
        const previousIdleRun = makeRun(
          "run:prev",
          MessageId.make("msg:prev"),
          "completed",
          "2026-12-09T11:00:00.000Z",
          "2026-12-09T11:05:00.000Z",
        );
        const queuedWakeRun = makeRun(
          "run:wake",
          WAKE_MESSAGE_ID,
          "running",
          "2026-12-09T12:00:01.000Z",
          null,
        );
        const suppressedWithRun = yield* nukoCommentsForRunningWorker(
          makePrWakeEvent(),
          makeProjections({
            runs: [previousIdleRun, queuedWakeRun],
            messages: [
              { id: WAKE_MESSAGE_ID, text: '- 1 new comment:\n  - reviewer: "Please rename foo"' },
            ],
            thread: liveWatchedThread(),
          }),
        );
        assert.isTrue(suppressedWithRun);

        // Idle worker with ONLY a wakeMessage (no actual queued/active wake run) must NOT suppress!
        const allowedWithoutWakeRun = yield* nukoCommentsForRunningWorker(
          makePrWakeEvent(),
          makeProjections({
            runs: [previousIdleRun],
            messages: [
              {
                id: WAKE_MESSAGE_ID,
                text: '- 1 new comment:\n  - reviewer: "Looks close, one nit"',
              },
            ],
            thread: liveWatchedThread({ pendingBackgroundTasks: [] }),
          }),
        );
        assert.isFalse(allowedWithoutWakeRun);

        // Multi-PR event where one PR is NOT watched on the worker must NOT suppress!
        const allowedOnUnmatchedPr = yield* nukoCommentsForRunningWorker(
          makePrWakeEvent({
            summary: "#506: new comments; #507: new comments",
            pullRequests: [
              { host: "github.com", repository: "acme/app", number: 506 },
              { host: "github.com", repository: "acme/app", number: 507 },
            ],
          }),
          makeProjections({
            runs: [previousIdleRun, queuedWakeRun],
            messages: [
              { id: WAKE_MESSAGE_ID, text: '- 1 new comment:\n  - reviewer: "Please rename foo"' },
            ],
            thread: liveWatchedThread(),
          }),
        );
        assert.isFalse(allowedOnUnmatchedPr);

        // Absent reviewDecision with potential CHANGES_REQUESTED review remark (#pullrequestreview-) fails open!
        const allowedOnPotentialReviewBlocker = yield* nukoCommentsForRunningWorker(
          makePrWakeEvent(),
          makeProjections({
            runs: [previousIdleRun, queuedWakeRun],
            messages: [
              {
                id: WAKE_MESSAGE_ID,
                text: '- 1 new comment:\n  - reviewer: "Fix auth" https://github.com/acme/app/pull/506#pullrequestreview-999',
              },
            ],
            thread: liveWatchedThread(),
          }),
        );
        assert.isFalse(allowedOnPotentialReviewBlocker);
      }),
  );

  it.effect(
    "preserves parent-Bot wake when worker is dead, archived, unwatched, blocked, or non-comment escalation/blocker occurs",
    () =>
      Effect.gen(function* () {
        const wakeRun = makeRun(
          "run:wake",
          WAKE_MESSAGE_ID,
          "running",
          "2026-12-09T12:00:01.000Z",
          null,
        );
        const benignMessage = [
          { id: WAKE_MESSAGE_ID, text: '- 1 new comment:\n  - reviewer: "Nit"' },
        ];

        // 1. Deleted worker -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({ deletedAt: "2026-12-09T11:59:00.000Z" }),
            }),
          ),
        );

        // 2. Archived worker -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({ archivedAt: "2026-12-09T11:59:00.000Z" }),
            }),
          ),
        );

        // 3. Unwatched worker -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({ pendingBackgroundTasks: [], pullRequests: [] }),
            }),
          ),
        );

        // 4. Watch ended (PR merged/closed) -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent({ watchEnded: true }),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread(),
            }),
          ),
        );

        // 5. Check failure / merge conflict summary -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent({ summary: "#506: checks failed, new comments" }),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread(),
            }),
          ),
        );

        // 6. Review blocker (CHANGES_REQUESTED) in wake text or PR snapshot -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [wakeRun],
              messages: [
                {
                  id: WAKE_MESSAGE_ID,
                  text: "- 1 new comment:\n  - reviewer: CHANGES_REQUESTED on auth.ts",
                },
              ],
              thread: liveWatchedThread(),
            }),
          ),
        );
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({
                pullRequests: [
                  {
                    ...liveWatchedThread().pullRequests[0]!,
                    snapshot: {
                      ...liveWatchedThread().pullRequests[0]!.snapshot,
                      reviewDecision: "changes-requested" as const,
                    },
                  },
                ],
              }),
            }),
          ),
        );

        // 7. Worker blocked on pending approval request -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [wakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({
                pendingRuntimeRequest: { kind: "approval", id: "req:1" },
              }),
            }),
          ),
        );

        // 8. Worker's wake run failed -> must wake parent Bot.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [
                makeRun(
                  "run:wake",
                  WAKE_MESSAGE_ID,
                  "failed",
                  "2026-12-09T12:00:01.000Z",
                  "2026-12-09T12:00:05.000Z",
                ),
              ],
              messages: benignMessage,
              thread: liveWatchedThread(),
            }),
          ),
        );

        // 9. Already-running worker must still satisfy ALL safety invariants before suppressing:
        //    unrelated running turn alone (no wake run), unmatched PR, or review permalink with
        //    reviewDecision: null must NEVER suppress the parent wake.
        const runningOtherWork = makeRun(
          "run:other",
          MessageId.make("msg:other"),
          "running",
          "2026-12-09T11:55:00.000Z",
          null,
        );
        const queuedWakeRun = makeRun("run:wake-queued", WAKE_MESSAGE_ID, "queued", null, null);
        // Unrelated running turn with NO wake run and review permalink with reviewDecision: null -> NOT suppressed.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork],
              messages: [
                {
                  id: WAKE_MESSAGE_ID,
                  text: '- 1 new comment:\n  - reviewer: "Fix auth" https://github.com/acme/app/pull/506#pullrequestreview-999',
                },
              ],
              thread: liveWatchedThread(),
            }),
          ),
        );
        // Unrelated running turn with benign comment but NO queued/active wake run -> NOT suppressed.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork],
              messages: benignMessage,
              thread: liveWatchedThread(),
            }),
          ),
        );
        // Unrelated running turn + queued wake run, but reviewDecision: null with review permalink -> NOT suppressed.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork, queuedWakeRun],
              messages: [
                {
                  id: WAKE_MESSAGE_ID,
                  text: '- 1 new comment:\n  - reviewer: "Fix auth" https://github.com/acme/app/pull/506#pullrequestreview-999',
                },
              ],
              thread: liveWatchedThread(),
            }),
          ),
        );
        // Unrelated running turn + queued wake run, but one event PR is not watched -> NOT suppressed.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent({
              summary: "#506: new comments; #507: new comments",
              pullRequests: [
                { host: "github.com", repository: "acme/app", number: 506 },
                { host: "github.com", repository: "acme/app", number: 507 },
              ],
            }),
            makeProjections({
              runs: [runningOtherWork, queuedWakeRun],
              messages: benignMessage,
              thread: liveWatchedThread(),
            }),
          ),
        );
        // Unrelated running turn + queued wake run + all PRs watched + benign comment -> suppressed cleanly.
        assert.isTrue(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork, queuedWakeRun],
              messages: benignMessage,
              thread: liveWatchedThread(),
            }),
          ),
        );
        // Archived, approval-blocked, and changes-requested guards also remain enforced.
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork, queuedWakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({ archivedAt: "2026-12-09T11:59:00.000Z" }),
            }),
          ),
        );
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork, queuedWakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({
                pendingRuntimeRequest: { kind: "approval", id: "req:run" },
              }),
            }),
          ),
        );
        assert.isFalse(
          yield* nukoCommentsForRunningWorker(
            makePrWakeEvent(),
            makeProjections({
              runs: [runningOtherWork, queuedWakeRun],
              messages: benignMessage,
              thread: liveWatchedThread({
                pullRequests: [
                  {
                    ...liveWatchedThread().pullRequests[0]!,
                    snapshot: {
                      ...liveWatchedThread().pullRequests[0]!.snapshot,
                      reviewDecision: "changes-requested" as const,
                    },
                  },
                ],
              }),
            }),
          ),
        );
      }),
  );
});
