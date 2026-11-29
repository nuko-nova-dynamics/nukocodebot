import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ThreadId,
  RunId,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";

import { BotService, type BotWake } from "../bots/BotService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import { nextReadRetry } from "./linkedWorkerRetry.ts";
import { followLinkedWorker, linkedReadEnded } from "./linkedWorkerWatches.ts";

const botThreadId = ThreadId.make("bot");
const target = { environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("worker") };
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("home"),
  requestNamespace: "linked-worker-test",
  client: undefined,
  thread: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const snapshot = (status: string, items: ReadonlyArray<object> = [], pendingRequestCount = 0) =>
  ({
    thread: { latestRunId: "run", pendingRequestCount },
    recentRuns: [{ runId: "run", status, ordinal: 2 }],
    items,
    hasMore: false,
    nextPosition: null,
  }) as unknown as OrchestratorMcpThreadReadResult;

it.effect.each(["completed", "failed", "interrupted"])(
  "reports a %s run after an outage or a fresh follower start",
  (status: string) =>
    Effect.gen(function* () {
      const wakes: BotWake[] = [];
      const bots = {
        wakeLinkedWorker: (wake: BotWake) =>
          Effect.sync(() => {
            wakes.push(wake);
          }),
      };
      const follow = (
        reply: Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>,
      ) =>
        Effect.exit(
          followLinkedWorker({ readThread: () => reply }, bots, scope, botThreadId, target),
        );
      yield* follow(Effect.succeed(snapshot("running")));
      const unavailable = new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Link unavailable",
      });
      expect((yield* follow(Effect.fail(unavailable)))._tag).toBe("Failure");
      expect(wakes).toHaveLength(0);
      yield* follow(Effect.succeed(snapshot(status)));
      yield* follow(Effect.succeed(snapshot(status)));
      expect(wakes).toHaveLength(2);
      expect(wakes[0]?.key).toBe(wakes[1]?.key);
      expect(wakes[0]?.text).toContain(`turn ${status}`);
      expect(wakes[0]?.text).toContain('environmentId "remote"');
      expect(wakes[0]?.ends).toEqual(status === "interrupted" ? [] : [target]);
    }),
);

it.effect("wakes for open requests and skips requests already answered", () =>
  Effect.gen(function* () {
    const wakes: BotWake[] = [];
    const bots = {
      wakeLinkedWorker: (wake: BotWake) =>
        Effect.sync(() => {
          wakes.push(wake);
        }),
    };
    const items = [
      { itemId: "approval", type: "approval_request", visibility: "local", status: "pending" },
      { itemId: "question", type: "user_input_request", visibility: "local", status: "waiting" },
    ];
    const follow = (reply: OrchestratorMcpThreadReadResult) =>
      followLinkedWorker(
        { readThread: () => Effect.succeed(reply) },
        bots,
        scope,
        botThreadId,
        target,
      );
    yield* follow(snapshot("waiting", items, 2));
    expect(wakes.map((wake) => wake.notification.summary)).toEqual([
      "Linked worker requested an approval",
      "Linked worker requested an answer",
    ]);
    yield* follow(
      snapshot(
        "completed",
        items.map((item) => ({ ...item, status: "completed" })),
      ),
    );
    expect(wakes.slice(2).map((wake) => wake.notification.summary)).toEqual([
      "Linked worker's turn completed",
    ]);
    expect(new Set(wakes.map((wake) => wake.key)).size).toBe(3);
  }),
);

it("ends gone targets and backs off transient read failures", () => {
  expect(
    linkedReadEnded(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "Thread deleted" }),
    ),
  ).toBe(true);
  expect(
    linkedReadEnded(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "The link to Mac expired. Link it again.",
      }),
    ),
  ).toBe(true);
  expect(
    linkedReadEnded(
      new OrchestratorMcpFailure({ code: "orchestration_error", message: "Mac did not answer." }),
    ),
  ).toBe(false);
  const first = nextReadRetry(1000);
  expect(first).toEqual({ since: 1000, delay: 5000 });
  expect(nextReadRetry(6000, first)).toEqual({ since: 1000, delay: 10000 });
  expect(nextReadRetry(1000000, { since: 1000, delay: 250000 }).delay).toBe(300000);
});

it.effect("retires an archived Bot's linked watch without sending a wake", () => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread(botThreadId, {
    botConfig: { enabled: true, muteChildren: false },
  });
  return Effect.gen(function* () {
    const bots = yield* BotService;
    yield* bots.addWatch(bot.id, { ...target, reason: "launched" });
    bot.archivedAt = "2026-11-29T00:00:00.000Z";
    expect(yield* bots.pruneInactiveLinkedWatches(bot.id)).toBe(true);
    expect(yield* bots.watches(bot.id)).toEqual([]);
    expect(orchestration.sent).toEqual([]);
  }).pipe(provideBots(orchestration));
});

it.effect("keeps the interrupted watch and reports its restart continuation", () =>
  Effect.gen(function* () {
    const wakes: BotWake[] = [];
    const watched = { ...target, runId: RunId.make("original") };
    const first = {
      ...snapshot("interrupted"),
      thread: { ...snapshot("interrupted").thread, latestRunId: watched.runId },
      recentRuns: [{ ...snapshot("interrupted").recentRuns[0]!, runId: watched.runId, ordinal: 1 }],
    };
    const read = (reply: OrchestratorMcpThreadReadResult) =>
      followLinkedWorker(
        { readThread: () => Effect.succeed(reply) },
        {
          wakeLinkedWorker: (wake) =>
            Effect.sync(() => {
              wakes.push(wake);
            }),
        },
        scope,
        botThreadId,
        watched,
      );
    yield* read(first);
    expect(wakes[0]?.ends).toEqual([]);
    const resumed = snapshot("completed");
    yield* read({ ...resumed, recentRuns: [...resumed.recentRuns, ...first.recentRuns] });
    expect(wakes[0]?.key).toBe(wakes[1]?.key);
    expect(wakes[2]?.notification.outcome).toBe("completed");
    expect(wakes[2]?.ends).toEqual([watched]);
  }),
);

it.effect("tells open work what a linked thread showed: a waiting approval, then its end", () =>
  Effect.gen(function* () {
    const reads: Array<{ waitingForInput: boolean; title: string }> = [];
    const ended: Array<string> = [];
    const openWork = {
      linkedRead: (input: { waitingForInput: boolean; title: string }) =>
        Effect.sync(() => {
          reads.push({ waitingForInput: input.waitingForInput, title: input.title });
        }),
      linkedEnded: (input: { outcome: string }) =>
        Effect.sync(() => {
          ended.push(input.outcome);
        }),
    };
    const bots = { wakeLinkedWorker: () => Effect.void };
    const watched = { ...target, runId: RunId.make("run") };
    const approval = {
      itemId: "approval-1",
      type: "approval_request",
      visibility: "local",
      status: "pending",
      updatedAt: "2026-11-29T14:00:00.000Z",
    };
    const waiting = snapshot("running", [approval], 1);
    yield* followLinkedWorker(
      {
        readThread: () =>
          Effect.succeed({ ...waiting, thread: { ...waiting.thread, title: "Build" } }),
      },
      bots,
      scope,
      botThreadId,
      watched,
      0,
      openWork,
    );
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(snapshot("running")) },
      bots,
      scope,
      botThreadId,
      watched,
      1,
      openWork,
    );
    yield* followLinkedWorker(
      { readThread: () => Effect.succeed(snapshot("completed")) },
      bots,
      scope,
      botThreadId,
      watched,
      1,
      openWork,
    );
    // Every read reports; input follows the thread's open requests, not the page.
    expect(reads.map((read) => read.waitingForInput)).toEqual([true, false, false]);
    expect(ended).toEqual(["completed"]);
  }),
);
