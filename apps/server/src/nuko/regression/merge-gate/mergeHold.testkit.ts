import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  nukoPropagateRuleBundleAroundLaunch,
  nukoReconcileLocalWorkerTaskGrant,
} from "../../constitution/propagate.ts";
import {
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { world } from "../../openWork/OpenWorkService.testkit.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import { nukoBotMergeCheckAction } from "../../pullRequests/tools.ts";
import { answers, input, withGh } from "../../pullRequests/tools.testkit.ts";

export const harbor = ThreadId.make("bot-harbor");
export const studio = ThreadId.make("bot-studio");
export const chief = ThreadId.make("bot-chief");
export const checkout = ThreadId.make("worker-checkout");
export const menu = ThreadId.make("worker-menu");

export const pm = (hour: number, minute = 0) => Date.UTC(2026, 11, 23, hour + 17, minute);

interface Said {
  readonly id: MessageId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly role: "user";
  readonly text: string;
  readonly createdAt: DateTime.Utc;
  readonly createdBy: "user" | "agent";
  readonly creationSource: "web" | "server" | "mcp";
  readonly senderThreadId?: ThreadId;
}

const shellOf = (id: ThreadId, title: string, botConfig: object | null) => ({
  id,
  title,
  botConfig,
  lineage: { parentThreadId: null },
  archivedAt: null,
  deletedAt: null,
  activeRunId: null as RunId | null,
  pendingRuntimeRequest: null,
});

export const makeHoldWorld = () => {
  const shells = new Map([
    [harbor, shellOf(harbor, "Harbor", { enabled: true })],
    [studio, shellOf(studio, "Studio", { enabled: true })],
    [chief, shellOf(chief, "Chief", { enabled: true, chief: true })],
  ]);
  const said: Array<Said> = [];
  const runsOf = (threadId: ThreadId) =>
    [...new Set(said.filter((one) => one.threadId === threadId).map(({ runId }) => runId))].map(
      (id, index) => ({
        id,
        ordinal: index + 1,
        userMessageId: said.find(({ runId }) => runId === id)!.id,
        startedAt: said.find(({ runId }) => runId === id)!.createdAt,
        completedAt: null,
      }),
    );
  const threads = {
    getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
    getMessagesById: (threadId: ThreadId, ids: ReadonlyArray<MessageId>) =>
      Effect.succeed(
        new Map(
          said
            .filter((one) => one.threadId === threadId && ids.includes(one.id))
            .map((one) => [one.id, one]),
        ),
      ),
    getThreadRecords: (
      threadId: ThreadId,
      _fields: unknown,
      filter: { readonly messageRunIds?: ReadonlyArray<RunId>; readonly turnItemRunId?: RunId },
    ) =>
      Effect.succeed({
        runs: runsOf(threadId),
        messages: said.filter(
          (one) => one.threadId === threadId && (filter.messageRunIds?.includes(one.runId) ?? true),
        ),
        turnItems: said
          .filter((one) => one.threadId === threadId && one.runId === filter.turnItemRunId)
          .map((one, index) => ({
            type: "user_message",
            ordinal: index,
            inputIntent: index === 0 ? "turn_start" : "steer",
            messageId: one.id,
            startedAt: one.createdAt,
          })),
      }),
    dispatch: () => Effect.succeed({}),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];
  const layerThreads = Layer.succeed(ThreadManagementService.ThreadManagementService, threads);
  const openWork = world(layerThreads);
  openWork.shells.clear();
  for (const [id, shell] of shells) openWork.shells.set(id, shell as never);

  const says = Effect.fn("HoldWorld.says")(function* (
    by: "owner" | "report" | "bot",
    chat: ThreadId,
    turn: string,
    text: string,
    atMs: number,
  ) {
    yield* TestClock.setTime(atMs + 1);
    const message: Said = {
      id: MessageId.make(`message-${said.length + 1}`),
      threadId: chat,
      runId: RunId.make(turn),
      role: "user",
      text,
      createdAt: DateTime.makeUnsafe(atMs),
      createdBy: by === "owner" ? "user" : "agent",
      creationSource: by === "owner" ? "web" : by === "bot" ? "mcp" : "server",
      ...(by === "bot" ? { senderThreadId: harbor } : {}),
    };
    said.push(message);
    shells.get(chat)!.activeRunId = message.runId;
    return message.id;
  });

  const asBot = (bot: ThreadId) =>
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-home"),
      requestNamespace: "mcp",
      thread: { threadId: bot, bot: true, subagent: false },
    } as unknown as McpInvocationContext.McpInvocationScope);

  const messages = Effect.fn("HoldWorld.messages")(function* (
    worker: ThreadId,
    title: string,
    atMs: number,
    assignment: "same" | "new" = "same",
  ) {
    yield* TestClock.setTime(atMs);
    const service = yield* OpenWork;
    const launching = !shells.has(worker);
    const bot = shells.get(harbor)!;
    if (launching) {
      shells.set(worker, shellOf(worker, title, null));
      yield* nukoPropagateRuleBundleAroundLaunch(
        bot as never,
        worker,
        false,
        Effect.succeed(false),
      )(Effect.void);
    } else {
      yield* nukoReconcileLocalWorkerTaskGrant(worker);
    }
    const runId = RunId.make(`run-${worker}-${atMs}`);
    openWork.runs.set(`${worker}:${runId}`, {
      ordinal: launching || assignment === "new" ? 1 : 2,
      status: "running",
    });
    const starter = said.find((one) => one.runId === bot.activeRunId);
    yield* service.onDomainEvent({
      type: "message.updated",
      threadId: worker,
      payload: {
        id: `sent-${worker}-${atMs}`,
        threadId: worker,
        runId,
        role: "user",
        text: title,
        senderThreadId: harbor,
        createdBy: "agent",
        creationSource: "mcp",
        nukoBotTurn: {
          bot: "Harbor",
          ...(starter?.createdBy === "user" ? { personRunId: starter.runId } : {}),
        },
      },
    } as unknown as OrchestrationV2DomainEvent);
  }, asBot(harbor));

  const check = (
    worker: ThreadId,
    options: {
      readonly by?: ThreadId;
      readonly path?: string;
      readonly approval?: { readonly botThreadId: ThreadId; readonly messageId: MessageId };
    } = {},
  ) =>
    nukoBotMergeCheckAction({
      ...input,
      workerThreadId: worker,
      ...(options.approval === undefined ? {} : { ownerApproval: options.approval }),
    }).pipe(
      withGh(answers(options.path ?? "apps/web/src/components/Footer.tsx")).provide,
      asBot(options.by ?? harbor),
    );

  const endTurn = Effect.sync(() => {
    for (const bot of [harbor, studio, chief]) shells.get(bot)!.activeRunId = null;
  });

  const play = <A, E>(
    story: Effect.Effect<A, E, OpenWork | ThreadManagementService.ThreadManagementService>,
  ) =>
    TestClock.setTime(pm(2, 59)).pipe(
      Effect.andThen(
        openWork.start((service) =>
          story.pipe(Effect.provideService(OpenWork, service), Effect.provide(layerThreads)),
        ),
      ),
    );

  return { says, messages, check, endTurn, play };
};

export const withHoldStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => setConstitutionStoreForTest(createConstitutionStore())),
    () => effect,
    () => Effect.sync(resetConstitutionStoreForTest),
  );
