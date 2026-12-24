import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  botChatRunIds,
  ClaudeSettings,
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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

const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-sonnet-4-6" };
const lead = ThreadId.make("thread:lead");
const bot = ThreadId.make("thread:bot");
const NEWS = "The review approved it";
type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

/** The real server and Claude adapter; only the Claude processes are scripted. */
const world = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nuko-turn-ends-" });
  const fake = yield* makeFakeClaudeQueryRunner({ manual: true });
  const registry = Layer.unwrap(
    Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId,
        settings: { ...Schema.decodeSync(ClaudeSettings)({}), homePath },
        environment: {},
        attachmentsDir: homePath,
        fileSystem,
        path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: fake.runner,
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
        resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
      });
      return ProviderAdapterRegistry.layerFromAdapters([adapter]);
    }),
  ).pipe(Layer.provide(AdapterHarness.testLayer()));
  const layer = ProviderReplayHarness.layerWithRegistry({ name: "claude-turn-ends" }, registry);
  return { claude: fake.controller, layer };
});
type Claude = Effect.Success<typeof world>["claude"];

const processOf = (claude: Claude, threadId: ThreadId) =>
  claude.openedInputs().findLastIndex((opened) => opened.threadId === threadId);
const says = (claude: Claude, threadId: ThreadId, frame: Parameters<Claude["emit"]>[0]) =>
  Effect.suspend(() => claude.emit(frame, processOf(claude, threadId)));

const eventually = <A, E, R>(what: string, read: Effect.Effect<A | undefined | false, E, R>) =>
  Effect.gen(function* () {
    for (;;) {
      const found = yield* read;
      if (found !== undefined && found !== false) return found;
      yield* Effect.sleep("10 millis");
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.die(new Error(`never happened: ${what}`)),
    }),
  );
const read = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.getThreadProjection(threadId));
const inThread = <A>(
  threadId: ThreadId,
  what: string,
  pick: (projection: OrchestrationV2ThreadProjection) => A | undefined | false,
) => eventually(what, Effect.map(read(threadId), pick));

const dispatch = (command: OrchestrationV2Command) =>
  Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.dispatch(command));
const open = (threadId: ThreadId, isBot = false) =>
  dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:claude-turn-ends"),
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

const given = (claude: Claude, text: string) =>
  claude.offers().filter((offer) => JSON.stringify(offer.message.content).includes(text));
const uuidOf = (claude: Claude, text: string, nth = 0) =>
  eventually(
    `Claude is given "${text}"`,
    Effect.sync(() => given(claude, text)[nth]?.uuid),
  );

/** Claude ends its own turn about a finished command just as `news` joins it, then takes the news. */
const newsJoinsAsTheTurnEnds = Effect.fn("newsJoinsAsTheTurnEnds")(function* (
  claude: Claude,
  threadId: ThreadId,
  task: string,
  news: ReturnType<typeof dispatch>,
) {
  const first = yield* uuidOf(claude, task);
  yield* says(claude, threadId, F.init());
  yield* says(claude, threadId, 
    F.taskStarted({
      taskId: "build",
      toolUseId: "toolu-build",
      description: "Build",
      isBackgrounded: true,
      taskType: "local_bash",
    }),
  );
  yield* eventually(
    "the agent waits for its build",
    ThreadManagementService.ThreadManagementService.use((threads) =>
      threads.awaitBackgroundTasks({ threadId, taskIds: ["build"], awaited: true }),
    ).pipe(Effect.orElseSucceed(() => undefined)),
  );
  yield* says(claude, threadId, F.result({ result: "Building.", userMessageUuid: first }));
  yield* inThread(threadId, "the first turn ends", ({ runs }) => runs[0]?.status === "completed");
  yield* says(claude, threadId, F.taskNotification({ taskId: "build", toolUseId: "toolu-build" }));
  yield* says(claude, threadId, F.init());
  yield* says(claude, threadId, F.assistantText("Waiting for the review."));
  yield* inThread(threadId, "Claude's own turn shows", ({ messages }) =>
    messages.some(({ text }) => text === "Waiting for the review."),
  );
  yield* news;
  const uuid = yield* uuidOf(claude, NEWS);
  yield* says(claude, threadId, F.commandLifecycle(uuid, "queued"));
  yield* says(claude, threadId, 
    F.result({ result: "Waiting for the review.", origin: { kind: "task-notification" } }),
  );
  // Claude's stop hooks run before it starts on the message.
  yield* Effect.sleep("150 millis");
  yield* says(claude, threadId, F.commandLifecycle(uuid, "started"));
  yield* says(claude, threadId, F.init());
  // The time Claude needs for its first word.
  yield* Effect.sleep("300 millis");
  return uuid;
});
const claudeAnswers = Effect.fn("claudeAnswers")(function* (
  claude: Claude,
  threadId: ThreadId,
  uuid: string,
  text: string,
) {
  yield* says(claude, threadId, F.assistantText(text, { userMessageUuids: [uuid] }));
  yield* says(claude, threadId, F.result({ result: text, userMessageUuid: uuid }));
});
const runOf = ({ messages, runs }: OrchestrationV2ThreadProjection, text: string) => {
  const message = messages.find((candidate) => candidate.text === text);
  return runs.find((run) => run.id === message?.runId);
};

describe("a message that reaches Claude in the second its turn ends", () => {
  it.live("is answered by a worker, whose session closes only after that", () =>
    Effect.gen(function* () {
      const { claude, layer } = yield* world;
      yield* Effect.gen(function* () {
        yield* open(lead);
        yield* send(lead, "Lead the work");
        yield* uuidOf(claude, "Lead the work");
        const parent = yield* inThread(lead, "the lead works", ({ runs }) => runs[0]);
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
        const worker = yield* inThread(
          lead,
          "the worker exists",
          ({ subagents }) => subagents[0]?.childThreadId ?? undefined,
        );
        const uuid = yield* newsJoinsAsTheTurnEnds(
          claude,
          worker,
          "Fix the queue",
          send(worker, NEWS, { ...fromAnAgent, deliveryIntent: "steer" }),
        );
        assert.strictEqual(claude.closeCount(), 0);

        yield* claudeAnswers(claude, worker, uuid, "Pushed.");
        const task = yield* inThread(lead, "the lead hears the end", ({ subagents }) =>
          subagents[0]?.status === "completed" ? subagents[0] : undefined,
        );
        assert.strictEqual(task.result, "Pushed.");
        yield* eventually(
          "the finished worker's session closes",
          Effect.sync(() => claude.closeCount() === 1),
        );
        assert.lengthOf(given(claude, NEWS), 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const ownerWritesToTheBot = Effect.fn("ownerWritesToTheBot")(function* (claude: Claude) {
    yield* open(lead);
    yield* open(bot, true);
    yield* send(bot, "Watch the build", fromAnAgent);
    return yield* newsJoinsAsTheTurnEnds(
      claude,
      bot,
      "Watch the build",
      send(bot, NEWS, { deliveryIntent: "steer" }),
    );
  });

  it.live("is answered by a Bot where its owner sees it", () =>
    Effect.gen(function* () {
      const { claude, layer } = yield* world;
      yield* Effect.gen(function* () {
        yield* claudeAnswers(claude, bot, yield* ownerWritesToTheBot(claude), "Pushed.");
        const run = yield* inThread(bot, "the answer", (projection) => {
          const answer = runOf(projection, "Pushed.");
          return answer?.status === "completed" && { id: answer.id, projection };
        });
        assert.isTrue(botChatRunIds(run.projection).has(run.id));
        assert.lengthOf(given(claude, NEWS), 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["its process exits", "the answer fails", "another Bot stops it"] as const)(
    "is given to a Bot once more when %s before the answer",
    (cut) =>
      Effect.gen(function* () {
        const { claude, layer } = yield* world;
        yield* Effect.gen(function* () {
          const uuid = yield* ownerWritesToTheBot(claude);
          if (cut === "its process exits") yield* claude.endProcess(processOf(claude, bot));
          else if (cut === "the answer fails")
            yield* says(claude, bot, 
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
          const again = yield* uuidOf(claude, NEWS, 1);
          yield* says(claude, bot, F.init());
          yield* claudeAnswers(claude, bot, again, "Pushed.");
          yield* inThread(bot, "the answer", (projection) => {
            const answer = runOf(projection, "Pushed.");
            return answer?.status === "completed" && botChatRunIds(projection).has(answer.id);
          });
          assert.lengthOf(given(claude, NEWS), 2);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("waits on hold when the owner stops the Bot before the answer", () =>
    Effect.gen(function* () {
      const { claude, layer } = yield* world;
      yield* Effect.gen(function* () {
        yield* ownerWritesToTheBot(claude);
        const runId = yield* inThread(
          bot,
          "the turn runs",
          ({ runs }) => runs.find((run) => run.status === "running")?.id,
        );
        yield* dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId: bot,
          runId,
          holdQueue: true,
        });
        const run = yield* inThread(bot, "the message waits", (projection) => {
          const waiting = runOf(projection, NEWS);
          return waiting?.status === "queued" && waiting;
        });
        assert.isTrue(run.queueHeld);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
