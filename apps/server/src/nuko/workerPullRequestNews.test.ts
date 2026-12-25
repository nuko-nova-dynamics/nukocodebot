import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import { nukoWorkerHandlesPullRequestNews } from "./workerPullRequestNews.ts";

const worker = ThreadId.make("thread:worker");
const news = MessageId.make("message:pr-watch:1");
const event: MilestoneEvent = {
  id: MilestoneId.make(`pr.watch_wake:${news}`),
  type: "pr.watch_wake",
  occurredAt: "2026-12-09T12:00:00.000Z",
  projectId: null,
  parentThreadId: null,
  isSubagentChild: false,
  actor: { type: "system", label: "pull request watch" },
  threadId: worker,
  pullRequests: [{ host: "github.com", repository: "acme/app", number: 506 }],
  outcome: "failed",
  summary: "#506: checks failed",
  watchEnded: false,
};

const handles = (
  status: OrchestrationV2Run["status"] | undefined,
  thread: { readonly archivedAt?: string; readonly asks?: string } | null = {},
  queueHeld = false,
) =>
  nukoWorkerHandlesPullRequestNews(event, {
    findThread: () =>
      Effect.succeed(
        (thread === null
          ? null
          : { id: worker, deletedAt: null, archivedAt: thread.archivedAt ?? null }) as never,
      ),
    getThreadShell: () =>
      Effect.succeed({
        pendingRuntimeRequest: thread?.asks === undefined ? null : { kind: thread.asks },
      } as never),
    getThreadRecords: () =>
      Effect.succeed({
        runs:
          status === undefined
            ? []
            : [{ id: RunId.make("run"), status, queueHeld, userMessageId: news }],
      } as never),
  });

it.effect("a worker awake on its pull request's news handles it, whatever the news is", () =>
  Effect.gen(function* () {
    for (const status of ["queued", "running", "completed"] as const)
      assert.isTrue(yield* handles(status), status);
  }),
);

it.effect("the Bot is woken when the worker cannot act on the news", () =>
  Effect.gen(function* () {
    for (const status of ["failed", "cancelled", "interrupted", undefined] as const)
      assert.isFalse(yield* handles(status), status ?? "no turn for it");
    assert.isFalse(yield* handles("running", null), "deleted");
    assert.isFalse(yield* handles("running", { archivedAt: "2026-12-09T11:00:00.000Z" }));
    assert.isFalse(yield* handles("queued", { asks: "command" }), "waits for an approval");
    assert.isFalse(yield* handles("queued", {}, true), "its queue is paused");
  }),
);
