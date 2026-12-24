import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { presentThreadShell } from "../../../packages/client-runtime/src/state/models.ts";
import { partitionThreadList } from "../../../packages/client-runtime/src/state/threadList.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "../../../packages/client-runtime/src/state/threadStatus.ts";
import { threadShellFromProjection } from "../src/orchestration-v2/ProjectionStore.ts";
import type { StepFailed } from "../testkit/story/Report.ts";
import { projectionOf, type CommandBuilder } from "../testkit/story/ThreadCommands.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const environmentId = EnvironmentId.make("environment:resting");

const fromBot = {
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId: Thread.ref("bot"),
} as const;

const commandEnded = (
  options: { readonly awaited?: true; readonly creationSource?: "provider" | "server" } = {},
) =>
  ({
    createdBy: "agent",
    creationSource: options.creationSource ?? "provider",
    ...(options.awaited === true ? {} : { nukoUnawaitedWork: true as const }),
    notification: {
      source: { kind: "command", commandCount: 1 },
      outcome: "completed",
      summary: "Command finished",
    },
  }) as const;

const followUpWithoutReason = {
  createdBy: "agent",
  creationSource: "provider",
  notification: {
    source: { kind: "background_task" },
    outcome: "updated",
    summary: "Background task updated",
  },
} as const;

const housekeeping = {
  createdBy: "agent",
  creationSource: "server",
  idleCompaction: "onReturn",
} as const;

type Placement = {
  readonly section: "active" | "working" | "settled";
  readonly aboveNewer: boolean;
  readonly unread: boolean;
  readonly status: string;
  readonly announced: string | null;
};

const placeOf = (shell: OrchestrationV2ThreadShell, newerAt: DateTime.Utc): Placement => {
  const visited = { ...shell, lastVisitedAt: DateTime.add(newerAt, { milliseconds: -1 }) };
  const row = presentThreadShell(environmentId, visited);
  const newer = presentThreadShell(environmentId, {
    ...visited,
    id: Thread.ref("newer"),
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    createdAt: newerAt,
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunCompletedAt: null,
    latestRunRestingSince: null,
    activeRunId: null,
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    status: "idle",
  });
  const list = partitionThreadList({
    threads: [row, newer],
    now: DateTime.formatIso(newerAt),
    workingShelfEnabled: true,
  });
  const isRow = (thread: { readonly id: ThreadId }) => thread.id === row.id;
  return {
    section: list.workingThreads.some(isRow)
      ? "working"
      : list.settledThreads.some(isRow)
        ? "settled"
        : "active",
    aboveNewer: list.activeThreads.findIndex(isRow) === 0,
    unread: hasUnseenCompletion(row),
    status: resolveThreadListRowStatus(row),
    announced:
      projectThreadAwarenessV2({ environmentId, project: { title: "Project" }, thread: shell })
        ?.phase ?? null,
  };
};

const storyClock = () => {
  let newerAt: DateTime.Utc | undefined;
  const rememberNow = Story.perform(
    "another thread arrives after this one finished",
    Effect.map(DateTime.now, (now) => {
      newerAt = now;
    }),
  );
  const listed = (thread: ThreadId, expected: Partial<Placement>) =>
    [
      Story.shell(thread, (shell) => {
        const place = placeOf(shell, newerAt!);
        assert.deepEqual({ ...place, ...expected }, place);
      }),
      Story.projection(thread, (projection: OrchestrationV2ThreadProjection) => {
        const place = placeOf(threadShellFromProjection(projection), newerAt!);
        assert.deepEqual({ ...place, ...expected }, place);
      }),
    ] as const;
  return { rememberNow, listed };
};

const AT_REST = {
  section: "active",
  aboveNewer: false,
  unread: false,
  status: "ready",
  announced: null,
} as const;
const BACK_ON_TOP = { section: "active", aboveNewer: true } as const;

const turnStarts = (thread: ThreadId) =>
  [
    Story.call(Provider.startTurn, { threadId: thread }),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(thread)),
  ] as const;

const finishedWorker = (thread: ThreadId) =>
  [
    Story.when(Thread.create(thread)),
    Story.when(Thread.send(thread, "build it", fromBot)),
    ...turnStarts(thread),
    Story.emit(Provider.assistantMessage(thread, "Done, reported.")),
    Story.emit(Provider.turnCompleted(thread)),
    Story.advance("1 minute"),
  ] as const;

const settled = (thread: ThreadId) =>
  [
    Story.when(Thread.settle(thread)),
    Story.call(Provider.unloadThread, { threadId: thread }),
    Story.succeed(Provider.unloadThread),
  ] as const;

type PullRequestSync = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.pull-request-watch.sync" }
>;

const pullRequestSync = (
  thread: ThreadId,
  watch: { readonly checksPending: boolean },
  wake?: "remarks" | "checks",
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `pull request sync${wake === undefined ? "" : ` (${wake})`}`,
  threadId: thread,
  build: Effect.fn("pullRequestSync")(function* (ctx, threadId): Effect.fn.Return<
    PullRequestSync,
    StepFailed
  > {
    const { thread: stored } = yield* projectionOf(ctx.orchestrator, threadId);
    const link = stored.pullRequests![0]!;
    const news: Pick<PullRequestSync, "wake"> =
      wake === undefined
        ? {}
        : {
            wake: {
              messageId: ctx.nextMessageId("message:pr-watch"),
              text: "News on the pull request",
              notification: {
                source: { kind: "monitor" },
                outcome: "updated",
                summary: wake === "remarks" ? "#7: new comments" : "#7: checks passed",
              },
            },
          };
    return {
      type: "thread.pull-request-watch.sync" as const,
      commandId: ctx.nextCommandId("pr-sync"),
      threadId,
      host: link.host,
      repository: link.repository,
      number: link.number,
      startedAt: link.watch!.startedAt,
      watch: { ...link.watch!, ...watch },
      ...news,
    };
  }),
});

describe("Regressions: automatic turns on finished threads", () => {
  it.effect("the end of a command nobody waited for leaves a finished worker in its place", () => {
    const story = Story.make({ name: "resting-command" });
    const worker = Thread.ref("resting-command");
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, "Command finished", commandEnded())),
      ...turnStarts(worker),
      ...listed(worker, AT_REST),
      Story.emit(Provider.assistantMessage(worker, "Nothing changed.")),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, AT_REST),

      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, "Command finished", commandEnded())),
      ...turnStarts(worker),
      ...listed(worker, AT_REST),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, AT_REST),
    );
  });

  it.effect("pull request news leaves a finished worker in its place", () => {
    const story = Story.make({ name: "resting-pull-request" });
    const worker = Thread.ref("resting-pull-request");
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      Story.when(Thread.watchPr(worker, 7)),
      Story.when(pullRequestSync(worker, { checksPending: false })),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(pullRequestSync(worker, { checksPending: false }, "remarks")),
      ...turnStarts(worker),
      ...listed(worker, AT_REST),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, AT_REST),
    );
  });

  it.effect("a worker that waits for its checks comes back when they finish", () => {
    const story = Story.make({ name: "resting-pending-checks" });
    const worker = Thread.ref("resting-pending-checks");
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      Story.when(Thread.watchPr(worker, 7)),
      Story.when(pullRequestSync(worker, { checksPending: true })),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(pullRequestSync(worker, { checksPending: false }, "checks")),
      ...turnStarts(worker),
      ...listed(worker, { section: "working" }),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, { ...BACK_ON_TOP, unread: true }),
    );
  });

  it.effect("a settled thread stays settled when its command ends", () => {
    const story = Story.make({ name: "resting-settled" });
    const worker = Thread.ref("resting-settled");
    const { rememberNow, listed } = storyClock();
    const stays = { section: "settled", unread: false, status: "ready", announced: null } as const;
    return story(
      ...finishedWorker(worker),
      rememberNow,
      Story.advance("5 seconds"),
      ...settled(worker),
      Story.when(Thread.queue(worker, "Command finished", commandEnded())),
      ...turnStarts(worker),
      ...listed(worker, stays),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, stays),
    );
  });

  it.effect.each([{ from: "finished" as const }, { from: "settled" as const }])(
    "a $from thread stays in place when a second command ends during its automatic turn",
    ({ from }) => {
      const story = Story.make({ name: `resting-overlap-${from}` });
      const worker = Thread.ref(`resting-overlap-${from}`);
      const { rememberNow, listed } = storyClock();
      const stays = {
        ...AT_REST,
        section: from === "settled" ? ("settled" as const) : ("active" as const),
      };
      return story(
        ...finishedWorker(worker),
        rememberNow,
        Story.advance("5 seconds"),
        ...(from === "settled" ? settled(worker) : []),
        Story.when(Thread.queue(worker, "First command finished", commandEnded())),
        ...turnStarts(worker),
        Story.when(Thread.queue(worker, "Second command finished", commandEnded())),
        ...listed(worker, stays),
        Story.emit(Provider.turnCompleted(worker)),
        ...turnStarts(worker),
        ...listed(worker, stays),
        Story.emit(Provider.turnCompleted(worker)),
        ...listed(worker, stays),
      );
    },
  );

  it.effect.each([
    { during: "a quiet turn", asked: { text: "Command finished", options: commandEnded() } },
    { during: "housekeeping", asked: { text: "/compact", options: housekeeping } },
    { during: "new work", asked: { text: "now ship it", options: fromBot } },
  ])("an empty follow-up during $during changes nothing about it", ({ during, asked }) => {
    const name = `resting-follow-up-${during.replaceAll(" ", "-")}`;
    const story = Story.make({ name });
    const worker = Thread.ref(name);
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, asked.text, asked.options)),
      ...(during === "housekeeping"
        ? [
            Story.call(Provider.compactThread, { threadId: worker }),
            Story.succeed(Provider.compactThread),
            Story.emit(Provider.turnRunning(worker)),
          ]
        : turnStarts(worker)),
      Story.when(Thread.queue(worker, "Continue", followUpWithoutReason)),
      Story.emit(Provider.turnCompleted(worker)),
      ...turnStarts(worker),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, during === "new work" ? { ...BACK_ON_TOP, unread: true } : AT_REST),
    );
  });

  it.effect.each([{ creationSource: "provider" as const }, { creationSource: "server" as const }])(
    "a worker that waits for its own tests continues when they finish ($creationSource wake)",
    ({ creationSource }) => {
      const story = Story.make({ name: `resting-awaited-${creationSource}` });
      const worker = Thread.ref(`resting-awaited-${creationSource}`);
      const { rememberNow, listed } = storyClock();
      return story(
        Story.when(Thread.create(worker)),
        Story.when(Thread.send(worker, "run the tests", fromBot)),
        ...turnStarts(worker),
        Story.emit(
          Provider.backgroundTasks(worker, [{ taskId: "tests", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.turnCompleted(worker)),
        rememberNow,
        Story.advance("1 minute"),
        ...listed(worker, { section: "working" }),
        Story.emit(Provider.backgroundTasks(worker, [])),
        Story.when(
          Thread.queue(worker, "Tests finished", commandEnded({ awaited: true, creationSource })),
        ),
        ...turnStarts(worker),
        ...listed(worker, { section: "working", announced: "running" }),
        Story.emit(Provider.assistantMessage(worker, "All tests pass.")),
        Story.emit(Provider.turnCompleted(worker)),
        ...listed(worker, { ...BACK_ON_TOP, unread: true, announced: "completed" }),
      );
    },
  );

  it.effect("a person who asked for the work sees its result arrive", () => {
    const story = Story.make({ name: "resting-person" });
    const thread = Thread.ref("resting-person");
    const { rememberNow, listed } = storyClock();
    return story(
      Story.runningTurn(thread, "run the tests and tell me"),
      Story.emit(Provider.turnCompleted(thread)),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(thread, "Tests finished", commandEnded())),
      ...turnStarts(thread),
      ...listed(thread, { section: "working" }),
      Story.emit(Provider.turnCompleted(thread)),
      ...listed(thread, { ...BACK_ON_TOP, unread: true }),
    );
  });

  it.effect.each([{ from: "finished" as const }, { from: "settled" as const }])(
    "a $from thread comes back when its automatic turn fails",
    ({ from }) => {
      const story = Story.make({ name: `resting-failure-${from}` });
      const worker = Thread.ref(`resting-failure-${from}`);
      const { rememberNow, listed } = storyClock();
      return story(
        ...finishedWorker(worker),
        ...(from === "settled" ? settled(worker) : []),
        rememberNow,
        Story.advance("1 minute"),
        Story.when(Thread.queue(worker, "Command finished", commandEnded())),
        ...turnStarts(worker),
        Story.emit(Provider.turnFailed(worker, { message: "The provider failed" })),
        ...listed(worker, { ...BACK_ON_TOP, status: "failed", announced: "failed" }),
      );
    },
  );

  it.effect("a failed automatic turn stays in view when the next one succeeds", () => {
    const story = Story.make({ name: "resting-failure-overlap" });
    const worker = Thread.ref("resting-failure-overlap");
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, "First command finished", commandEnded())),
      ...turnStarts(worker),
      Story.when(Thread.queue(worker, "Second command finished", commandEnded())),
      Story.emit(Provider.turnFailed(worker, { message: "The provider failed" })),
      ...turnStarts(worker),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, { ...BACK_ON_TOP, unread: true }),
    );
  });

  it.effect.each([{ from: "finished" as const }, { from: "settled" as const }])(
    "a $from thread comes back when its automatic turn asks a question",
    ({ from }) => {
      const story = Story.make({ name: `resting-question-${from}` });
      const worker = Thread.ref(`resting-question-${from}`);
      const { rememberNow, listed } = storyClock();
      return story(
        ...finishedWorker(worker),
        ...(from === "settled" ? settled(worker) : []),
        rememberNow,
        Story.advance("1 minute"),
        Story.when(Thread.queue(worker, "Command finished", commandEnded())),
        ...turnStarts(worker),
        Story.emit(Provider.userInputRequest(worker, { id: "which-one" })),
        ...listed(worker, { ...BACK_ON_TOP, status: "input", announced: "waiting_for_input" }),
        Story.when(Thread.respond(worker, "which-one", { answers: { choice: "first" } })),
        Story.call(Provider.respondToRuntimeRequest, { threadId: worker }),
        Story.succeed(Provider.respondToRuntimeRequest),
        ...listed(worker, { section: "working" }),
      );
    },
  );

  it.effect("a settled thread comes back when its automatic turn starts work it waits for", () => {
    const story = Story.make({ name: "resting-awaited-work" });
    const worker = Thread.ref("resting-awaited-work");
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      ...settled(worker),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, "Command finished", commandEnded())),
      ...turnStarts(worker),
      Story.emit(
        Provider.backgroundTasks(worker, [{ taskId: "tests", kind: "command", awaited: true }]),
      ),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, { section: "working" }),
    );
  });

  it.effect("a settled thread comes back when its automatic turn watches a pull request", () => {
    const story = Story.make({ name: "resting-watch" });
    const worker = Thread.ref("resting-watch");
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      ...settled(worker),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, "Command finished", commandEnded())),
      ...turnStarts(worker),
      Story.when(Thread.watchPr(worker, 7)),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, { section: "working" }),
    );
  });

  it.effect.each([
    { when: "after the automatic turn" as const },
    { when: "during the automatic turn" as const },
  ])("new work from a Bot $when brings a settled thread back", ({ when }) => {
    const during = when === "during the automatic turn";
    const story = Story.make({ name: `resting-new-work-${during ? "during" : "after"}` });
    const worker = Thread.ref(`resting-new-work-${during ? "during" : "after"}`);
    const { rememberNow, listed } = storyClock();
    return story(
      ...finishedWorker(worker),
      ...settled(worker),
      rememberNow,
      Story.advance("1 minute"),
      Story.when(Thread.queue(worker, "Command finished", commandEnded())),
      ...turnStarts(worker),
      ...(during
        ? [
            Story.when(Thread.steer(worker, "one more thing", fromBot)),
            Story.call(Provider.steerTurn, { threadId: worker }),
            Story.succeed(Provider.steerTurn),
          ]
        : [
            Story.emit(Provider.turnCompleted(worker)),
            Story.when(Thread.send(worker, "one more thing", fromBot)),
            ...turnStarts(worker),
          ]),
      ...listed(worker, { section: "working" }),
      Story.emit(Provider.turnCompleted(worker)),
      ...listed(worker, { ...BACK_ON_TOP, unread: true }),
    );
  });
});
