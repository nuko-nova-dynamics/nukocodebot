import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { botChatRunIds } from "@t3tools/contracts/bots";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import * as ClaudeAdapter from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  ClaudeSdkFrames as F,
  makeFakeClaudeQueryRunner,
} from "../../../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-sonnet-4-6" };
const lead = ThreadId.make("thread:lead");
const bot = ThreadId.make("thread:bot");
const NEWS = "The review approved it";
type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
type Services =
  | Orchestrator.OrchestratorV2
  | ThreadManagementService.ThreadManagementService
  | Scope.Scope;

const makeClaude = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<void>();
  const changed = Effect.asVoid(PubSub.publish(changes, undefined));
  const fake = yield* makeFakeClaudeQueryRunner({ manual: true, onOffer: () => changed });
  const { controller } = fake;
  const says = (threadId: ThreadId, frame: Parameters<typeof controller.emitAndWait>[0]) =>
    Effect.suspend(() => controller.emitAndWait(frame, processOf(threadId)));
  const processOf = (threadId: ThreadId) =>
    controller.openedInputs().findLastIndex((opened) => opened.threadId === threadId);
  const eventually = <A, E, R>(read: Effect.Effect<A | undefined | false, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const next = yield* PubSub.subscribe(changes);
        let found = yield* read;
        while (found === undefined || found === false) {
          yield* PubSub.take(next);
          found = yield* read;
        }
        return found;
      }),
    );
  const given = (text: string) =>
    controller
      .offers()
      .filter(({ message }) => JSON.stringify(message.content).includes(text))
      .map(({ uuid }) => uuid!);
  return {
    runner: fake.runner,
    changed,
    says,
    given,
    exits: (threadId: ThreadId) => Effect.suspend(() => controller.endProcess(processOf(threadId))),
    isClosed: () => controller.closeCount() > 0,
    isGiven: (text: string, nth = 0) => eventually(Effect.sync(() => given(text)[nth])),
    inThread: <A>(
      threadId: ThreadId,
      pick: (projection: OrchestrationV2ThreadProjection) => A | undefined | false,
    ) =>
      eventually(
        Orchestrator.OrchestratorV2.use((orchestrator) =>
          Effect.map(orchestrator.getThreadProjection(threadId), pick),
        ),
      ),
  };
});
type Claude = Effect.Success<typeof makeClaude>;

const withClaude = <E>(story: (claude: Claude) => Effect.Effect<void, E, Services>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nuko-turn-ends-" });
    const claude = yield* makeClaude;
    const registry = Layer.unwrap(
      Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId,
          settings: { ...CLAUDE_SETTINGS, homePath },
          environment: {},
          attachmentsDir: homePath,
          fileSystem,
          path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: claude.runner,
          continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
          resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
        });
        return ProviderAdapterRegistry.layerFromAdapters([adapter]);
      }),
    ).pipe(Layer.provide(AdapterHarness.testLayer()));
    yield* Effect.gen(function* () {
      const { streamStoredEvents } = yield* Orchestrator.OrchestratorV2;
      yield* streamStoredEvents.pipe(
        Stream.runForEach(() => claude.changed),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* story(claude);
    }).pipe(
      Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: "turn-ends" }, registry)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const dispatch = (command: OrchestrationV2Command) =>
  Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.dispatch(command));
const open = (threadId: ThreadId, isBot = false) =>
  dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:turn-ends"),
    title: "Guide",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(isBot ? { botConfig: { enabled: true, muteChildren: false } } : {}),
  });
const send = (threadId: ThreadId, text: string, sender: Partial<Dispatch> = {}) =>
  dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`send:${text}`),
    threadId,
    messageId: MessageId.make(`message:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...sender,
  });
const fromAnAgent = { createdBy: "agent", creationSource: "mcp", senderThreadId: lead } as const;

const runWith = ({ messages, runs }: OrchestrationV2ThreadProjection, text: string) => {
  const message = messages.find((candidate) => candidate.text === text);
  return runs.find((run) => run.id === message?.runId);
};

const claudeStartsOnNewsAsItsOwnTurnEnds = Effect.fn("claudeStartsOnNewsAsItsOwnTurnEnds")(
  function* (
    claude: Claude,
    threadId: ThreadId,
    task: string,
    sendNews: ReturnType<typeof dispatch>,
  ) {
    const says = (frame: Parameters<Claude["says"]>[1]) => claude.says(threadId, frame);
    const taskUuid = yield* claude.isGiven(task);
    yield* says(F.init());
    yield* says(
      F.taskStarted({
        taskId: "build",
        toolUseId: "toolu-build",
        description: "Build",
        isBackgrounded: true,
        taskType: "local_bash",
      }),
    );
    yield* claude.inThread(threadId, ({ providerThreads }) =>
      providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0),
    );
    yield* ThreadManagementService.ThreadManagementService.use((threads) =>
      threads.awaitBackgroundTasks({ threadId, taskIds: ["build"], awaited: true }),
    );
    yield* says(F.result({ result: "Building.", userMessageUuid: taskUuid }));
    yield* claude.inThread(threadId, ({ runs }) => runs[0]?.status === "completed");
    yield* says(F.taskNotification({ taskId: "build", toolUseId: "toolu-build" }));
    yield* says(F.init());
    yield* says(F.assistantText("Waiting for the review."));
    yield* claude.inThread(threadId, (projection) =>
      runWith(projection, "Waiting for the review."),
    );
    yield* sendNews;
    const uuid = yield* claude.isGiven(NEWS);
    yield* says(
      F.result({ result: "Waiting for the review.", origin: { kind: "task-notification" } }),
    );
    yield* says(F.commandLifecycle(uuid, "started"));
    yield* says(F.init());
    return uuid;
  },
);
const callsATool = (uuid: string) =>
  F.assistantToolUse(
    { id: "toolu-push", name: "Bash", input: { command: "git push" } },
    { userMessageUuids: [uuid] },
  );
const claudeAnswers = Effect.fn("claudeAnswers")(function* (
  claude: Claude,
  threadId: ThreadId,
  uuid: string,
) {
  yield* claude.says(threadId, F.assistantText("Pushed.", { userMessageUuids: [uuid] }));
  yield* claude.says(threadId, F.result({ result: "Pushed.", userMessageUuid: uuid }));
  return yield* claude.inThread(threadId, (projection) => {
    const run = runWith(projection, "Pushed.");
    return run?.status === "completed" && { run, projection };
  });
});

const ownerWritesToTheBot = Effect.fn("ownerWritesToTheBot")(function* (claude: Claude) {
  yield* open(lead);
  yield* open(bot, true);
  yield* send(bot, "Watch the build", fromAnAgent);
  return yield* claudeStartsOnNewsAsItsOwnTurnEnds(
    claude,
    bot,
    "Watch the build",
    send(bot, NEWS, { deliveryIntent: "steer" }),
  );
});

const resultReachesTheWorker = Effect.fn("resultReachesTheWorker")(function* (claude: Claude) {
  yield* open(lead);
  yield* send(lead, "Lead the work");
  yield* claude.isGiven("Lead the work");
  const parent = yield* claude.inThread(lead, ({ runs }) => runs[0]);
  yield* dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId: lead,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId!,
    task: "Fix the queue",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const worker = yield* claude.inThread(
    lead,
    ({ subagents }) => subagents[0]?.childThreadId ?? undefined,
  );
  const uuid = yield* claudeStartsOnNewsAsItsOwnTurnEnds(
    claude,
    worker,
    "Fix the queue",
    send(worker, NEWS, { ...fromAnAgent, deliveryIntent: "steer" }),
  );
  return { worker, uuid };
});

// Regression for f44d552b0c2
describe("a message that reaches Claude in the second its turn ends", () => {
  it.live("f44d552b0c2 is answered in that run by a worker, whose session closes only then", () =>
    withClaude((claude) =>
      Effect.gen(function* () {
        const { worker, uuid } = yield* resultReachesTheWorker(claude);
        assert.isFalse(claude.isClosed());
        const answer = yield* claudeAnswers(claude, worker, uuid);
        assert.strictEqual(answer.run.id, runWith(answer.projection, NEWS)?.id);
        const result = yield* claude.inThread(
          lead,
          ({ subagents }) => subagents[0]?.result ?? undefined,
        );
        assert.strictEqual(result, "Pushed.");
        yield* claude.inThread(worker, ({ providerSessions }) =>
          providerSessions.every(({ status }) => status === "stopped"),
        );
        assert.lengthOf(claude.given(NEWS), 1);
      }),
    ),
  );

  it.live(
    "f44d552b0c2 is not given to a worker again once Claude called a tool, and the lead hears it failed",
    () =>
      withClaude((claude) =>
        Effect.gen(function* () {
          const { worker, uuid } = yield* resultReachesTheWorker(claude);
          yield* claude.says(worker, callsATool(uuid));
          yield* claude.exits(worker);
          yield* claude.inThread(lead, ({ subagents }) => subagents[0]?.status === "failed");
          assert.lengthOf(claude.given(NEWS), 1);
        }),
      ),
  );

  it.live("f44d552b0c2 is answered by a Bot where its owner sees it", () =>
    withClaude((claude) =>
      Effect.gen(function* () {
        const uuid = yield* ownerWritesToTheBot(claude);
        const { run, projection } = yield* claudeAnswers(claude, bot, uuid);
        assert.isTrue(botChatRunIds(projection).has(run.id));
        assert.lengthOf(claude.given(NEWS), 1);
      }),
    ),
  );

  it.live.each(["its process exits", "the answer fails", "another Bot stops it"] as const)(
    "f44d552b0c2 is given to a Bot once more when %s before the answer",
    (cut) =>
      withClaude((claude) =>
        Effect.gen(function* () {
          const uuid = yield* ownerWritesToTheBot(claude);
          if (cut === "its process exits") yield* claude.exits(bot);
          else if (cut === "the answer fails")
            yield* claude.says(
              bot,
              F.result({
                result: "API Error: 500",
                isError: true,
                apiErrorStatus: 500,
                terminalReason: "api_error",
                userMessageUuid: uuid,
              }),
            );
          else
            yield* dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop"),
              threadId: bot,
              reason: "Stopped by an agent",
              stoppedBy: { threadId: lead },
            });
          const again = yield* claude.isGiven(NEWS, 1);
          yield* claude.says(bot, F.init());
          const { run, projection } = yield* claudeAnswers(claude, bot, again);
          assert.isTrue(botChatRunIds(projection).has(run.id));
          assert.lengthOf(claude.given(NEWS), 2);
        }),
      ),
  );

  it.live(
    "f44d552b0c2 is not given to a Bot again once Claude called a tool, and the owner sees it failed",
    () =>
      withClaude((claude) =>
        Effect.gen(function* () {
          const uuid = yield* ownerWritesToTheBot(claude);
          yield* claude.says(bot, callsATool(uuid));
          yield* claude.exits(bot);
          const { run, projection } = yield* claude.inThread(bot, (after) => {
            const joined = runWith(after, NEWS);
            return joined?.status === "failed" && { run: joined, projection: after };
          });
          assert.isTrue(botChatRunIds(projection).has(run.id));
          assert.isTrue(
            projection.turnItems.some((item) => item.type === "error" && item.runId === run.id),
          );
          yield* send(bot, "Are you there?");
          yield* claude.isGiven("Are you there?");
          assert.lengthOf(claude.given(NEWS), 1);
        }),
      ),
  );

  it.live("f44d552b0c2 waits on hold when the owner stops the Bot before the answer", () =>
    withClaude((claude) =>
      Effect.gen(function* () {
        yield* ownerWritesToTheBot(claude);
        const runId = yield* claude.inThread(
          bot,
          ({ runs }) => runs.find((run) => run.status === "running")?.id,
        );
        yield* dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId: bot,
          runId,
          holdQueue: true,
        });
        const waiting = yield* claude.inThread(bot, (projection) => {
          const run = runWith(projection, NEWS);
          return run?.status === "queued" && run;
        });
        assert.isTrue(waiting.queueHeld);
      }),
    ),
  );
});
