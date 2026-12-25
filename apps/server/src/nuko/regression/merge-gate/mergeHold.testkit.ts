import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import { OrchestratorToolkit } from "../../../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../../../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoBotTurn } from "../../botTurnNote.ts";
import type { HandedJob } from "../../constitution/handedOrder.ts";
import { evaluateSingleOwnerMessage } from "../../constitution/lineage.ts";
import {
  nukoPropagateRuleBundleAroundLaunch,
  nukoReconcileLocalWorkerTaskGrant,
} from "../../constitution/propagate.ts";
import {
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../../constitution/store.ts";
import { nukoSubjectKey } from "../../botChat/askSource.ts";
import { NukoBotChat } from "../../botChat/BotChatService.ts";
import { world } from "../../openWork/OpenWorkService.testkit.ts";
import { OpenWork } from "../../openWork/OpenWorkService.ts";
import type { OwnerAnswer } from "../../pullRequests/ownerAnswers.ts";
import { nukoBotMergeCheckAction } from "../../pullRequests/tools.ts";
import { answers, facts, input, withGh } from "../../pullRequests/tools.testkit.ts";

export const harbor = ThreadId.make("bot-harbor");
export const quay = ThreadId.make("bot-quay");
export const wharf = ThreadId.make("bot-wharf");
export const checkout = ThreadId.make("worker-checkout");
export const menu = ThreadId.make("worker-menu");

export const pm = (hour: number, minute = 0) => Date.UTC(2026, 11, 23, hour + 17, minute);

const openedAt =
  (gh: ReturnType<typeof answers>, atMs: number | undefined): ReturnType<typeof answers> =>
  (args) => {
    const answer = gh(args);
    return atMs === undefined || answer !== facts
      ? answer
      : facts.replace(
          '"state":"OPEN"',
          `"state":"OPEN","createdAt":"${DateTime.formatIso(DateTime.makeUnsafe(atMs))}"`,
        );
  };

export type Reading = (text: string) => Omit<OwnerAnswer, "messageId">;

const atFaceValue: Reading = (text) => {
  const { mergeWithheld, explicitLift } = evaluateSingleOwnerMessage(text);
  return { means: mergeWithheld ? "holds" : explicitLift ? "allows" : "nothing" };
};

interface Said {
  readonly id: MessageId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly role: "user";
  readonly text: string;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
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

export const makeHoldWorld = (role: { readonly chief?: true } = {}) => {
  const shells = new Map([
    [harbor, shellOf(harbor, "Harbor", { enabled: true, ...role })],
    [quay, shellOf(quay, "Quay", { enabled: true })],
    [wharf, shellOf(wharf, "Wharf", { enabled: true })],
  ]);
  const said: Array<Said> = [];
  const ended = new Map<RunId, DateTime.Utc>();
  const continues = new Map<RunId, RunId>();
  const workerRun = new Map<ThreadId, RunId>();
  const endOf = (threadId: ThreadId, id: RunId) => {
    const last = said.findLastIndex(({ runId }) => runId === id);
    const next = said.slice(last + 1).find((one) => one.threadId === threadId);
    return ended.get(id) ?? next?.createdAt ?? null;
  };
  const runsOf = (threadId: ThreadId) =>
    [...new Set(said.filter((one) => one.threadId === threadId).map(({ runId }) => runId))].map(
      (id, index) => ({
        id,
        ordinal: index + 1,
        userMessageId: said.find(({ runId }) => runId === id)!.id,
        startedAt: said.find(({ runId }) => runId === id)!.createdAt,
        completedAt: endOf(threadId, id),
        ...(continues.has(id) ? { restartContinuationOfRunId: continues.get(id) } : {}),
      }),
    );
  const threads = {
    getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
    getThreadRecords: (
      threadId: ThreadId,
      _fields: unknown,
      filter: {
        readonly messageIds?: ReadonlyArray<string>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly turnItemRunId?: RunId;
        readonly recentMessageLimit?: number;
      },
    ) =>
      Effect.succeed({
        runs: runsOf(threadId),
        messages: said
          .filter(
            (one) =>
              one.threadId === threadId &&
              (filter.messageIds?.includes(one.id) ?? true) &&
              (filter.messageRunIds?.includes(one.runId) ?? true),
          )
          .slice(-(filter.recentMessageLimit ?? said.length)),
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
    fields: Partial<Pick<Said, "id" | "senderThreadId">> = {},
  ) {
    yield* TestClock.setTime(atMs + 1);
    const message: Said = {
      id: MessageId.make(`message-${said.length + 1}`),
      threadId: chat,
      runId: RunId.make(turn),
      role: "user",
      text,
      createdAt: DateTime.makeUnsafe(atMs),
      updatedAt: DateTime.makeUnsafe(atMs),
      createdBy: by === "owner" ? "user" : "agent",
      creationSource: by === "owner" ? "web" : by === "bot" ? "mcp" : "server",
      ...(by === "bot" ? { senderThreadId: harbor } : {}),
      ...fields,
    };
    said.push(message);
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    if (sql !== undefined)
      yield* sql`
        INSERT OR REPLACE INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${message.id}, ${chat}, ${turn}, 'user', 0, ${DateTime.formatIso(message.createdAt)},
          ${DateTime.formatIso(message.createdAt)},
          json_object('text', ${text}, 'createdBy', ${message.createdBy}))
      `.pipe(Effect.orDie);
    shells.get(chat)!.activeRunId = message.runId;
    return message.id;
  });

  const edits = Effect.fn("HoldWorld.edits")(function* (from: string, to: string) {
    const index = said.findIndex(({ text }) => text === from);
    said[index] = { ...said[index]!, text: to, updatedAt: yield* DateTime.now };
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    if (sql !== undefined)
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.text', ${to})
        WHERE message_id = ${said[index]!.id}
      `.pipe(Effect.orDie);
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
    whileItRuns = false,
    job: HandedJob = { text: title },
  ) {
    yield* TestClock.setTime(atMs);
    const service = yield* OpenWork;
    const launching = !shells.has(worker);
    const bot = shells.get(harbor)!;
    if (launching) {
      shells.set(worker, shellOf(worker, title, null));
      openWork.shells.set(worker, shells.get(worker) as never);
      yield* nukoPropagateRuleBundleAroundLaunch(
        bot as never,
        worker,
        false,
        Effect.succeed(false),
        { job },
      )(Effect.void);
    } else {
      yield* nukoReconcileLocalWorkerTaskGrant(worker, job);
    }
    const runId = (whileItRuns && workerRun.get(worker)) || RunId.make(`run-${worker}-${atMs}`);
    workerRun.set(worker, runId);
    openWork.runs.set(`${worker}:${runId}`, {
      ordinal:
        openWork.runs.get(`${worker}:${runId}`)?.ordinal ??
        1 + [...openWork.runs.keys()].filter((key) => key.startsWith(`${worker}:`)).length,
      status: "running",
    });
    const startedIn = bot.activeRunId === null ? null : continues.get(bot.activeRunId);
    const starter = said.find((one) => one.runId === (startedIn ?? bot.activeRunId));
    const stamped = yield* nukoBotTurn(
      threads,
      { ...bot, botConfig: { enabled: true } } as never,
      true,
      { includeOwnerMessage: job.includeOwnerMessage, handedText: job.text },
    ).pipe(
      Effect.updateService(McpInvocationContext.McpInvocationContext, (scope) => ({
        ...scope,
        nukoCallerRun: bot.activeRunId === null ? null : { id: bot.activeRunId, enteredAt: atMs },
      })),
    );
    yield* service.onDomainEvent({
      type: "message.updated",
      threadId: worker,
      payload: {
        id: `sent-${worker}-${atMs}`,
        threadId: worker,
        runId,
        role: "user",
        text: job.text,
        senderThreadId: harbor,
        createdBy: "agent",
        creationSource: "mcp",
        nukoBotTurn: {
          bot: "Harbor",
          ...(starter?.createdBy === "user" ? { personRunId: bot.activeRunId! } : {}),
          ...(launching ? {} : { orderMessageIds: stamped.nukoBotTurn?.orderMessageIds }),
        },
      },
    } as unknown as OrchestrationV2DomainEvent);
  }, asBot(harbor));

  const launchesIdle = (worker: ThreadId) =>
    Effect.sync(() => {
      shells.set(worker, shellOf(worker, "Idle", null));
      openWork.shells.set(worker, shells.get(worker) as never);
    });

  const box = EnvironmentId.make("env-box");
  const linkedSends = PeerForwarding.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PeerMcpClient.PeerMcpClient, {
          call: ({ arguments: sent }: { readonly arguments: Record<string, unknown> }) =>
            Effect.succeed({
              threadId: sent.threadId ?? sent.title,
              runId: "run-linked",
              status: "running",
            }),
        } as unknown as PeerMcpClient.PeerMcpClient["Service"]),
        Layer.succeed(PeerLinks.PeerLinks, {
          get: () => Effect.succeedNone,
        } as unknown as PeerLinks.PeerLinks["Service"]),
        layerThreads,
        NodeCrypto.layerDigest,
      ),
    ),
  );
  const sendsLinked = Effect.fn("HoldWorld.sendsLinked")(function* (
    bot: ThreadId,
    worker: ThreadId,
    atMs: number,
    isNew: boolean,
    job: HandedJob,
  ) {
    yield* TestClock.setTime(atMs);
    const { activeRunId } = shells.get(bot)!;
    const scope = {
      environmentId: EnvironmentId.make("env-home"),
      requestNamespace: "mcp",
      thread: { threadId: bot, bot: true, subagent: false },
      nukoCallerRun: activeRunId === null ? null : { id: activeRunId, enteredAt: atMs },
      capabilities: new Set(["orchestration"]),
    } as unknown as McpInvocationContext.McpInvocationScope;
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const words = {
      message: job.text,
      ...(job.includeOwnerMessage === true ? { includeOwnerMessage: true } : {}),
    };
    yield* isNew
      ? forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, box, {
          projectId: "web",
          title: worker,
          ...words,
        } as never)
      : forwarding.call(scope, OrchestratorToolkit.tools.t3_thread_send, box, {
          threadId: worker,
          mode: "queue",
          ...words,
        } as never);
  }, Effect.provide(linkedSends));
  const messagesLinked = Effect.fn("HoldWorld.messagesLinked")(function* (
    worker: ThreadId,
    title: string,
    atMs: number,
    kind: "assignment" | "followUp",
    job: HandedJob = { text: title },
    whileItRuns = false,
  ) {
    const service = yield* OpenWork;
    const { activeRunId } = shells.get(harbor)!;
    yield* sendsLinked(harbor, worker, atMs, kind === "assignment", job);
    const runId = (whileItRuns && workerRun.get(worker)) || RunId.make(`run-${worker}-${atMs}`);
    workerRun.set(worker, runId);
    yield* service.linkedOpened({
      botThreadId: harbor,
      environmentId: box,
      threadId: worker,
      runId,
      title,
      machine: undefined,
      kind,
      callerRun: activeRunId === null ? null : { id: activeRunId, enteredAt: atMs },
      job,
    });
  }, asBot(harbor));
  const sendsToAnothersWorker = (
    worker: ThreadId,
    atMs: number,
    isLinked: boolean,
    job: HandedJob,
    bot: ThreadId = quay,
  ) =>
    isLinked
      ? sendsLinked(bot, worker, atMs, false, job)
      : TestClock.setTime(atMs).pipe(
          Effect.andThen(nukoReconcileLocalWorkerTaskGrant(worker, job)),
          asBot(bot),
        );

  const tapped = new Map<string, number>();
  const subjects = new Map<string, string>();
  const askedBy = new Map<string, ThreadId>();
  const cards = {
    delivery: {
      find: (questionId: string) =>
        Effect.succeed({
          botThreadId: askedBy.get(questionId) ?? harbor,
          answer: {},
          closed: false,
          shared: null,
          subjectKey: subjects.get(questionId) ?? null,
          answeredAt: tapped.has(questionId)
            ? DateTime.formatIso(DateTime.makeUnsafe(tapped.get(questionId)!))
            : null,
        }),
      openOwnTurn: () => Effect.succeed(false),
    },
  } as unknown as NukoBotChat["Service"];
  const taps = (
    question: string,
    turn: string,
    text: string,
    tappedAtMs: number | undefined,
    atMs: number,
    subject?: string,
    bot: ThreadId = harbor,
  ) => {
    askedBy.set(question, bot);
    if (subject !== undefined) subjects.set(question, nukoSubjectKey(subject)!);
    if (tappedAtMs !== undefined) tapped.set(question, tappedAtMs);
    return says("owner", bot, turn, text, atMs, {
      id: MessageId.make(`nuko-question-answer:${question}`),
    });
  };

  const checkWith = (
    worker: ThreadId | undefined,
    ownerMeant?: ReadonlyArray<OwnerAnswer>,
    path = "apps/web/src/components/Footer.tsx",
    isLinked = false,
    openedAtMs?: number,
  ) =>
    nukoBotMergeCheckAction({
      ...input,
      ...(isLinked ? { environmentId: box } : {}),
      ...(worker === undefined ? {} : { workerThreadId: worker }),
      showAnswers: true,
      ...(ownerMeant === undefined ? {} : { ownerMeant }),
    }).pipe(
      withGh(openedAt(answers(path), openedAtMs)).provide,
      asBot(harbor),
      Effect.provideService(NukoBotChat, cards),
    );

  const answerAll = Effect.fnUntraced(function* (
    worker: ThreadId,
    read: Reading,
    path?: string,
    isLinked?: boolean,
    openedAtMs?: number,
  ) {
    const ownerMeant: Array<OwnerAnswer> = [];
    const listed: Array<string> = [];
    const listedTexts: Array<string> = [];
    for (;;) {
      const checked = yield* checkWith(
        worker,
        listed.length === 0 ? undefined : ownerMeant,
        path,
        isLinked,
        openedAtMs,
      );
      const asked = [...(checked.ownerSaid ?? []), ...(checked.recordedAnswers ?? [])].filter(
        ({ messageId }) => !listed.includes(messageId),
      );
      if (asked.length === 0)
        return listed.length > 0
          ? { ...checked, listedTexts }
          : { ...(yield* checkWith(worker, [], path, isLinked, openedAtMs)), listedTexts };
      for (const { messageId } of asked) {
        const { text } = said.find(({ id }) => id === messageId)!;
        ownerMeant.push({ messageId, ...read(text) });
        listed.push(messageId);
        listedTexts.push(text);
      }
    }
  });

  const check = (worker: ThreadId, path?: string, read: Reading = atFaceValue) =>
    answerAll(worker, read, path);

  const endTurn = DateTime.now.pipe(
    Effect.map((now) => {
      for (const id of [harbor, quay, wharf]) {
        const bot = shells.get(id)!;
        if (bot.activeRunId !== null) ended.set(bot.activeRunId, now);
        bot.activeRunId = null;
      }
    }),
  );

  const restartsInto = (turn: string, next: string, atMs: number) => {
    continues.set(RunId.make(next), RunId.make(turn));
    return says("report", harbor, next, "Continue.", atMs, {
      id: MessageId.make(`message:restart-continuation:${turn}`),
    });
  };

  const whileStillRunning = <A, E, R>(turn: string, use: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      shells.get(harbor)!.activeRunId = RunId.make(turn);
      return use;
    }).pipe(
      Effect.tap(() => DateTime.now.pipe(Effect.map((now) => ended.set(RunId.make(turn), now)))),
    );

  const restart = <A, E>(
    after: Effect.Effect<A, E, OpenWork | ThreadManagementService.ThreadManagementService>,
  ) =>
    withHoldStore(
      openWork.start((service) =>
        after.pipe(Effect.provideService(OpenWork, service), Effect.provide(layerThreads)),
      ),
    );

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

  return {
    says,
    edits,
    taps,
    messages,
    messagesLinked,
    launchesIdle,
    sendsToAnothersWorker,
    check,
    checkWith,
    answerAll,
    endTurn,
    restartsInto,
    whileStillRunning,
    restart,
    play,
  };
};

export const withHoldStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => setConstitutionStoreForTest(createConstitutionStore())),
    () => effect,
    () => Effect.sync(resetConstitutionStoreForTest),
  );
