import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type NukoChainConfig, nukoIsBot } from "@t3tools/contracts/nuko";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";
import type { EffectOutboxV2Shape } from "../../orchestration-v2/EffectOutbox.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import type { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoContinues, nukoTurnRunIds } from "../botChat/sharedTurn.ts";
import { nukoCopyBotTurn } from "../botTurnNote.ts";
import { nukoTurnGroups } from "../messagesTogether.ts";
import { NUKO_UNANSWERED_SIGNAL } from "../openOwnerMessages.ts";
import { ownerWords } from "../owner.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoIsOwnersOwnStop } from "../ownerRunsNext.ts";
import { nukoContinueAfterRestart } from "../restartQueuedMessages.ts";
import { nukoWithEarlierTurns } from "../sendChoice.ts";
import { nukoCameWithTheStart } from "../readWithTheStart.ts";
import { nukoLimitedUntil } from "../usageLimitSend.ts";
import { forgetLaterNotice, makeNukoQuietNotices } from "../wakeNews.ts";
import type { CoreError } from "./core.ts";
import { nukoCoreDecides } from "./decides.ts";
import { type OwnerEvent, type OwnerMsg, type OwnerStep, stepOwner } from "./owner.ts";
import {
  ownerFacts,
  heldBy,
  nukoIsUnread,
  type OwnerKnown,
  type OwnerMoment,
  type OwnerRows,
  ownerWant,
} from "./ownerFacts.ts";

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type Message = OrchestrationV2ConversationMessage;
type WaitsFor = OrchestrationV2Run["nukoWaitsFor"];
type NewEvent = Omit<OrchestrationV2DomainEvent, "id">;
type Facts = ReturnType<typeof ownerFacts>;

const LOOK_AGAIN_MS = 60_000;
const TRIES_TO_PUT_BACK = 3;
const LEFT_BEHIND = "nuko-left-behind:";
const WORDS_QUOTED = 300;
const LATE_RESUME_MS = 5 * 60_000;
const JOIN_COMMAND = "command:core-join:";

export const nukoIsCoreJoin = (commandId: string) => commandId.startsWith(JOIN_COMMAND);

const WAITS_FOR: Partial<Record<OwnerStep["actions"][number]["why"], WaitsFor>> = {
  Starting: "starting",
  Stopping: "stopping",
  Resuming: "resuming",
  Limit: "limit",
  Owner: "owner",
  Other: "other",
};

type Held = OwnerMsg["held"];
type Known = Pick<OwnerKnown, "owed"> & { readonly openRunId: RunId | undefined };

const NOBODY_WAITS: Known = { owed: "No", openRunId: undefined };

interface NukoOwnerPlan {
  readonly place: "start" | "join" | "wait" | "known";
  readonly waitsFor: WaitsFor;
  readonly held: Held;
  readonly tries: number;
  readonly queuePosition: number | undefined;
  readonly frees: ReadonlySet<RunId>;
  readonly stops: RunId | undefined;
  readonly dropsResume: boolean;
}

export interface NukoAdvance {
  readonly failedRunId?: RunId;
  readonly endedRunId?: RunId;
  readonly queuedRunId?: RunId;
  readonly latestRunEnded?: boolean;
  readonly userStarted?: boolean;
  readonly nukoForceWorkspaceStart?: boolean;
  readonly nukoRunsRunId?: RunId;
  readonly nukoNotContinuedRunId?: RunId;
  readonly nukoBackupDecides?: boolean;
  readonly nukoNotTheOwner?: boolean;
  readonly nukoUnreadInRunId?: RunId;
}

const position = (run: OrchestrationV2Run) => run.queuePosition ?? run.ordinal;

const mayUseBackup = ({ thread }: Pick<OwnerRows, "thread">) => {
  const config = thread.botConfig as NukoChainConfig | undefined;
  return (
    config?.backupModel !== undefined &&
    !modelSelectionsEqual(config.backupModel, thread.modelSelection)
  );
};

const waitingIds = (step: OwnerStep, facts: Facts) =>
  step.state.msgs.flatMap(({ id, place }) =>
    place === "Waiting" ? [facts.messageIds[id - 1]!] : [],
  );

const positionOf = (
  messageId: string,
  line: ReadonlyArray<string>,
  runs: ReadonlyArray<OrchestrationV2Run>,
) => {
  for (const later of line.slice(line.indexOf(messageId) + 1)) {
    const run = runs.find(
      ({ status, userMessageId }) => status === "queued" && userMessageId === later,
    );
    if (run !== undefined) return position(run);
  }
  return undefined;
};

const lineRows = (
  step: OwnerStep,
  facts: Facts,
  runs: ReadonlyArray<OrchestrationV2Run>,
  now: DateTime.Utc,
  holds: {
    readonly held: (run: OrchestrationV2Run, at: DateTime.Utc) => OrchestrationV2Run;
    readonly freed: (run: OrchestrationV2Run) => OrchestrationV2Run;
  },
) => {
  const line = step.state.msgs.flatMap((msg) => {
    const run = runs.find(
      ({ status, userMessageId }) =>
        status === "queued" && userMessageId === facts.messageIds[msg.id - 1],
    );
    return run === undefined ? [] : [{ msg, run }];
  });
  const isInOrder = line.every(
    ({ run }, index) => index === 0 || position(line[index - 1]!.run) < position(run),
  );
  return line.flatMap(({ msg, run }, index) => {
    const wasHeld = heldBy(run, msg.from === "Owner" || msg.from === "Card");
    let row = run;
    if (msg.held !== "No" && (wasHeld !== msg.held || run.nukoHeldSince === undefined)) {
      row = {
        ...holds.held(wasHeld === "No" ? { ...run, queueHeld: false } : run, now),
        nukoHeldBy: msg.held === "Owner" ? "owner" : "other",
      };
    }
    if (msg.held === "No" && wasHeld !== "No") row = holds.freed(run);
    if ((row.nukoTries ?? 0) !== msg.tries) row = { ...row, nukoTries: msg.tries };
    if (!isInOrder && row.queuePosition !== index + 1) row = { ...row, queuePosition: index + 1 };
    if (row.nukoInLine !== true) row = { ...row, nukoInLine: true };
    return row === run ? [] : [row];
  });
};

const runUpdated = (run: OrchestrationV2Run, now: DateTime.Utc) =>
  ({
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: run,
  }) as const satisfies NewEvent;

const nukoGaveUpEvent = (run: OrchestrationV2Run, ordinal: number, now: DateTime.Utc) =>
  ({
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: {
      id: derive.runSignalTurnItem({ runId: run.id, signal: "nuko-not-sent" }),
      threadId: run.threadId,
      runId: run.id,
      nodeId: null,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: "Not sent yet",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "system_notice",
      level: "warning",
      message:
        "The agent could not be started, so it has not read this message. The message stays in line, and your next message here tries again.",
      nukoBotTool: true,
    },
  }) as const satisfies NewEvent;

const endedHow = (run: OrchestrationV2Run, turnItems: ReadonlyArray<OrchestrationV2TurnItem>) => {
  switch (run.status) {
    case "completed":
      return "Completed" as const;
    case "failed": {
      const failure = latestRootProviderFailure(run, turnItems);
      return failure?.class === "usage_limit" && failure.resetAt != null
        ? ("Limit" as const)
        : ("Failed" as const);
    }
    case "interrupted":
      return "Stopped" as const;
    default:
      return undefined;
  }
};

const logCoreError = (threadId: ThreadId) => (error: CoreError) =>
  Effect.logError("Nuko's core could not decide who gets the next turn", {
    threadId,
    code: error.code,
    trapKind: error.trapKind,
  });

export const nukoLineAfterRestart = Effect.fn("Nuko.lineAfterRestart")(function* (
  rows: OwnerRows,
  resumes: boolean,
) {
  const facts = ownerFacts(rows, {
    resumes,
    resuming: false,
    stuck: () => "Blocked",
    owed: "No",
    confirms: false,
    declined: new Set(),
    appliesModelLater: () => false,
    oneLine: true,
  });
  const step = yield* stepOwner({ state: facts.state, event: { kind: "Restarted" } }).pipe(
    Effect.tapError(logCoreError(rows.thread.id)),
    Effect.option,
  );
  if (Option.isNone(step)) return undefined;
  const gaveUp = new Set(
    step.value.actions.flatMap(({ kind, id }) => (kind === "GiveUp" ? [id] : [])),
  );
  return new Map<string, NukoRestartedPlace>(
    step.value.state.msgs.flatMap(({ id, place, held, tries, want }, index) =>
      place === "Waiting"
        ? [
            [
              facts.messageIds[id - 1]!,
              { position: index + 1, held, tries, now: want === "Now", gaveUp: gaveUp.has(id) },
            ] as const,
          ]
        : [],
    ),
  );
});

interface NukoRestartedPlace {
  readonly position: number;
  readonly held: Held;
  readonly tries: number;
  readonly now: boolean;
  readonly gaveUp: boolean;
}

export const nukoRestartedRows = (
  run: OrchestrationV2Run,
  { position: queuePosition, held, tries, now: wantsNow, gaveUp }: NukoRestartedPlace,
  now: DateTime.Utc,
): ReadonlyArray<NewEvent> => {
  const wasQueued = run.status === "queued";
  const wasHeld = run.queueHeld === true && run.nukoWorkspaceHeld !== true;
  if (wasQueued && wasHeld === (held !== "No") && run.queuePosition === queuePosition) return [];
  return [
    runUpdated(
      {
        ...run,
        status: "queued",
        startedAt: null,
        queuePosition,
        ...(tries === 0 ? {} : { nukoTries: tries }),
        ...(!wasQueued && wantsNow ? { nukoWaitsFor: "turn" as const } : {}),
        nukoInLine: true,
        ...(held !== "No" && !wasHeld
          ? {
              queueHeld: true,
              nukoHeldSince: DateTime.formatIso(now),
              nukoHeldBy: held === "Owner" ? ("owner" as const) : ("other" as const),
            }
          : {}),
      },
      now,
    ),
    ...(gaveUp ? [nukoGaveUpEvent(run, run.ordinal * 100 + 1, now)] : []),
  ];
};

const emptyRows = (createdWithTheMessage: OrchestrationV2AppThread): OwnerRows => ({
  thread: createdWithTheMessage,
  runs: [],
  messages: [],
  turnItems: [],
  providerTurns: [],
  providerThreads: [],
  providerSessions: [],
  runtimeRequests: [],
});

class OwnerTurnError extends Schema.TaggedError<OwnerTurnError>()("NukoOwnerTurnError", {
  threadId: Schema.String,
  cause: Schema.Defect(),
}) {}

const failsFor = (threadId: ThreadId) =>
  Effect.mapError((cause: object) => new OwnerTurnError({ threadId, cause }));

export const makeNukoOwnerTurn = Effect.fn("Nuko.makeOwnerTurn")(function* (deps: {
  readonly projectionStore: ProjectionStoreV2Shape;
  readonly effectOutbox: EffectOutboxV2Shape;
  readonly providerSessions: ProviderSessionManagerV2["Service"];
  readonly providerAdapters: ProviderAdapterRegistryV2["Service"];
  readonly serverSettings: ServerSettingsService["Service"];
  readonly withLock: <A, F>(threadId: ThreadId, use: Effect.Effect<A, F>) => Effect.Effect<A, F>;
  readonly awaitingCapture: (
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>>;
  readonly blocked: (
    thread: OrchestrationV2AppThread,
    runs: ReadonlyArray<OrchestrationV2Run>,
    model: ModelSelection,
  ) => Effect.Effect<boolean>;
  readonly leftOut: (rows: OwnerRows) => ReadonlySet<string>;
  readonly modelOf: (
    rows: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
    run: OrchestrationV2Run,
  ) => ModelSelection;
  readonly held: (run: OrchestrationV2Run, at: DateTime.Utc) => OrchestrationV2Run;
  readonly freed: (run: OrchestrationV2Run) => OrchestrationV2Run;
  readonly nextItemOrdinal: (thread: OrchestrationV2AppThread) => Effect.Effect<number, object>;
  readonly write: (events: ReadonlyArray<NewEvent>) => Effect.Effect<void, object>;
  readonly sql: SqlClient.SqlClient;
  readonly markReadWithTheStart: (item: OrchestrationV2TurnItem) => Effect.Effect<unknown>;
  readonly openOwnerMessages: (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    last: OrchestrationV2Run,
  ) => Effect.Effect<ReadonlyArray<Message>, object>;
  readonly showOpenOwnerMessages: (threadId: ThreadId, runId: RunId) => Effect.Effect<void, object>;
  readonly moveOnWithoutTheCore: (threadId: ThreadId) => Effect.Effect<unknown, object>;
  readonly dispatch: (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    > & {
      readonly steerFollowUpOfRunId?: RunId;
    },
  ) => Effect.Effect<unknown, object>;
  readonly start: (
    threadId: ThreadId,
    queuedRunId: RunId,
    alongRunIds: ReadonlyArray<RunId>,
    options: NukoAdvance | undefined,
  ) => Effect.Effect<unknown, object>;
}) {
  const { projectionStore, effectOutbox, providerSessions, providerAdapters, serverSettings } =
    deps;
  const looks = yield* FiberSet.make();
  const armed = new Set<string>();
  const refusals = new Map<
    ThreadId,
    { readonly attemptId: string | null; readonly ids: Set<string> }
  >();
  const puttingBack = new Set<ThreadId>();
  const leftBehind = new Map<
    RunId,
    {
      readonly threadId: ThreadId;
      readonly tries: number;
      readonly nextTryAt: number;
      readonly noted: ReadonlySet<MessageId>;
    }
  >();
  const notices = makeNukoQuietNotices(deps.sql);
  const backupPlans = new Map<ThreadId, { readonly runId: RunId; readonly isOver: boolean }>();

  const settingsNow = serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
  const neverBots = new Set<ThreadId>();
  const decides = (thread: OrchestrationV2AppThread | OrchestrationV2ThreadShell | null) => {
    if (nukoIsBot(thread))
      return Effect.map(settingsNow, (settings) => nukoCoreDecides(thread, settings));
    if (thread !== null && thread.botConfig == null) {
      if (neverBots.size >= 5_000) neverBots.clear();
      neverBots.add(thread.id);
    }
    return Effect.succeed(false);
  };
  const decidesFor = (threadId: ThreadId) =>
    neverBots.has(threadId)
      ? Effect.succeed(false)
      : Effect.flatMap(settingsNow, (settings) =>
          settings?.nukoCoreDecidesBotTurns === true
            ? projectionStore.findThread(threadId).pipe(Effect.flatMap(decides))
            : Effect.succeed(false),
        );

  const isStillTried = (threadId: ThreadId) =>
    [...leftBehind.values()].some(
      (left) => left.threadId === threadId && left.tries < TRIES_TO_PUT_BACK,
    );
  const countTry = (threadId: ThreadId, runId: RunId, now: number) => {
    const left = leftBehind.get(runId);
    if (left !== undefined && now < left.nextTryAt) return left;
    const counted = {
      threadId,
      tries: (left?.tries ?? 0) + 1,
      nextTryAt: now + LOOK_AGAIN_MS,
      noted: left?.noted ?? new Set<MessageId>(),
    };
    leftBehind.set(runId, counted);
    return counted;
  };
  const noteForTheBot = (threadId: ThreadId, message: Message) => {
    const { name, Name } = ownerWords();
    return notices
      .add(
        threadId,
        `${LEFT_BEHIND}${message.id}`,
        `${Name} also wrote what follows, and the server could not save it for a turn yet. It keeps trying, and the message will reach you by itself. When you write to ${name}, say that it still waits.\n\n"${nukoClip(message.text, WORDS_QUOTED)}"`,
      )
      .pipe(
        Effect.as([message.id]),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not note which message of its owner a Bot still waits for", {
            threadId,
            cause,
          }).pipe(Effect.as([])),
        ),
      );
  };

  const readRuns = Effect.fnUntraced(function* (threadId: ThreadId, keep: ReadonlyArray<RunId>) {
    const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
    const missing = keep.filter((id) => !runs.some((run) => run.id === id));
    const kept = yield* Effect.forEach(missing, (id) => projectionStore.getRun(threadId, id));
    return {
      thread,
      runs: [...runs, ...kept.flatMap((run) => run ?? [])].toSorted(
        (left, right) => left.ordinal - right.ordinal,
      ),
    };
  });

  const readRows = Effect.fnUntraced(function* (
    threadId: ThreadId,
    moment: OwnerMoment,
    keep: ReadonlyArray<RunId> = [],
    arriving?: Pick<Dispatch, "nukoAutoBotReply" | "nukoAskingRuns">,
  ) {
    const { thread, runs: stored } = yield* readRuns(threadId, [
      ...(moment.ended === undefined ? [] : [moment.ended]),
      ...keep,
    ]);
    const runs = moment.ended === undefined ? yield* deps.awaitingCapture(stored) : stored;
    const runIds = runs.map(({ id }) => id);
    const records = yield* projectionStore.getThreadRecords(
      threadId,
      [
        "messages",
        "providerTurns",
        "providerThreads",
        "providerSessions",
        "runtimeRequests",
        "turnItems",
      ],
      {
        messageRunIds: runIds,
        messageRoles: ["user"],
        turnItemRunIds: runIds,
        turnItemTypes: [
          "user_message",
          "notification",
          "run_interrupt_request",
          "error",
          "system_notice",
        ],
        providerTurnAttemptIds: runs.flatMap((run) =>
          run.activeAttemptId !== null && (isActiveRun(run) || run.id === moment.ended)
            ? [run.activeAttemptId]
            : [],
        ),
        runtimeRequestStatuses: ["pending"],
      },
    );
    let rows: OwnerRows = { ...records, thread, runs };
    const running = runs.findLast(isActiveRun);
    if (running === undefined) return rows;
    const goesOnWithAnEarlierTurn =
      nukoContinues(running) === undefined
        ? []
        : [{ nukoAutoBotReply: true as const, nukoAskingRuns: undefined }];
    const answers = runs.flatMap((run) => {
      const message = records.messages.find(({ id }) => id === run.userMessageId);
      return run.status === "queued" && run.nukoAutoBotReply === true && message !== undefined
        ? [{ nukoAutoBotReply: true as const, nukoAskingRuns: message.nukoAskingRuns }]
        : [];
    });
    for (const answer of [
      ...goesOnWithAnEarlierTurn,
      ...answers,
      ...(arriving === undefined ? [] : [arriving]),
    ])
      rows = yield* nukoWithEarlierTurns(rows, answer, running, (runId) =>
        projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
          runIds: [runId],
          messageRunIds: [runId],
          messageRoles: ["user"],
        }),
      );
    return rows;
  });

  const liveSession = Effect.fnUntraced(function* (
    rows: Pick<OwnerRows, "providerThreads">,
    run: OrchestrationV2Run | undefined,
  ) {
    const sessionId = rows.providerThreads.find(
      ({ id }) => id === run?.providerThreadId,
    )?.providerSessionId;
    if (sessionId == null) return undefined;
    return Option.getOrUndefined(
      yield* providerSessions.get(sessionId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
  });

  const limitOf = Effect.fnUntraced(function* (rows: OwnerRows, modelSelection: ModelSelection) {
    const workedSince = projectionStore.nukoProviderWorkedSince;
    const { instanceId } = modelSelection;
    const latest = latestExecutedRun(rows.runs);
    if (latest === null || latest.providerInstanceId === instanceId)
      return yield* nukoLimitedUntil({ ...rows, modelSelection, workedSince });
    const threadId = rows.thread.id;
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["error"],
    });
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const limitedRunIds = new Set(
      turnItems.flatMap((item) =>
        item.type === "error" &&
        item.runId !== null &&
        item.failure.class === "usage_limit" &&
        item.failure.resetAt != null &&
        Date.parse(item.failure.resetAt) > now
          ? [item.runId]
          : [],
      ),
    );
    const limited = (yield* Effect.forEach(limitedRunIds, (id) =>
      projectionStore.getRun(threadId, id),
    )).filter((run) => run?.providerInstanceId === instanceId);
    if (limited.length === 0) return undefined;
    const [lastThere] = yield* deps.sql<{ readonly run_id: RunId }>`
      SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND provider_instance_id = ${instanceId}
        AND status <> 'queued'
        AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
      ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC, run_id DESC
      LIMIT 1
    `;
    const runs = limited.flatMap((run) => (run?.id === lastThere?.run_id && run ? [run] : []));
    return yield* nukoLimitedUntil({ runs, turnItems, modelSelection, workedSince });
  });

  const plannedFor = Effect.fnUntraced(function* (rows: OwnerRows) {
    const latest = latestExecutedRun(rows.runs);
    if (latest?.status !== "failed") return undefined;
    const plan = backupPlans.get(rows.thread.id);
    if (plan?.runId === latest.id && !plan.isOver) return "backup" as const;
    const failure = latestRootProviderFailure(latest, rows.turnItems);
    if (failure?.class !== "usage_limit" || failure.resetAt == null) return undefined;
    const { limitRecovery } = rows.thread;
    const resumesItself =
      limitRecovery?.runId === latest.id
        ? limitRecovery.autoResume
        : (yield* settingsNow)?.autoResumeLimitedThreads === true;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return resumesItself && now < Date.parse(failure.resetAt) + LATE_RESUME_MS
      ? ("limit" as const)
      : undefined;
  });

  const know = Effect.fnUntraced(function* (
    rows: OwnerRows,
    arriving?: {
      readonly messageId: MessageId;
      readonly names?: ModelSelection | undefined;
      readonly runsOn: ModelSelection;
      readonly wantsToStop: boolean;
    },
  ) {
    const { thread, runs } = rows;
    const active = runs.findLast(isActiveRun);
    const mayAskWhoWaits =
      runs.length > 0 && (arriving === undefined ? active === undefined : arriving.wantsToStop);
    const queued = runs.filter(({ status }) => status === "queued");
    const { owed, openRunId } = mayAskWhoWaits
      ? yield* readOwed(thread.id, queued.length)
      : { owed: "No" as const, openRunId: undefined };
    const session = yield* liveSession(rows, active);
    const leftOut = deps.leftOut(rows);
    const byModel = new Map<string, OwnerMsg["stuck"]>();
    const stuckOn = Effect.fnUntraced(function* (model: ModelSelection) {
      const key = `${model.instanceId} ${model.model}`;
      const known = byModel.get(key);
      if (known !== undefined) return known;
      const stuck = (yield* deps.blocked(thread, runs, model))
        ? "Blocked"
        : (yield* limitOf(rows, model)) === undefined
          ? "No"
          : "Limit";
      byModel.set(key, stuck);
      return stuck;
    });
    const stuckMessages = new Map<string, OwnerMsg["stuck"]>();
    for (const run of queued)
      stuckMessages.set(run.userMessageId, yield* stuckOn(deps.modelOf(rows, run)));
    if (arriving !== undefined)
      stuckMessages.set(arriving.messageId, yield* stuckOn(arriving.runsOn));
    const stuckOnTheThreadsModel = yield* stuckOn(thread.modelSelection);
    const isWorkspaceBusy = queued.some(({ nukoWorkspaceHeld }) => nukoWorkspaceHeld === true);
    const waitsForAnEarlierOne = isStillTried(thread.id);
    const plan = yield* plannedFor(rows);
    const appliesLater: Array<ModelSelection> = [];
    if (active !== undefined && session !== undefined) {
      const others = [...queued.map(({ modelSelection }) => modelSelection), arriving?.names]
        .filter((selection) => selection !== undefined)
        .filter(
          (selection) =>
            selection.instanceId === active.providerInstanceId &&
            !modelSelectionsEqual(selection, active.modelSelection),
        );
      for (const target of others) {
        const transition = yield* providerAdapters.get(active.providerInstanceId).pipe(
          Effect.flatMap((adapter) =>
            adapter.planSelectionTransition({
              current: active.modelSelection,
              target,
              sessionCapabilities: session.providerSession.capabilities,
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (transition?.type === "apply_on_next_turn") appliesLater.push(target);
      }
    }
    const messages = new Map(rows.messages.map((message) => [message.id, message]));
    const line = queued
      .toSorted((left, right) => position(left) - position(right))
      .flatMap((run) => {
        const message = messages.get(run.userMessageId);
        return message === undefined || run.nukoGoesAlone === true ? [] : [{ run, message }];
      });
    const groups =
      active === undefined && line.length > 1
        ? yield* nukoTurnGroups(deps.sql, thread.id, line, (run) => deps.modelOf(rows, run))
        : new Map<string, number>();
    const refused = refusals.get(thread.id);
    return {
      resumes: nukoContinueAfterRestart(yield* settingsNow, thread.projectId),
      resuming: plan !== undefined || (yield* effectOutbox.nukoRestartContinuationDue(thread.id)),
      plan,
      stuck: (messageId) =>
        isWorkspaceBusy || waitsForAnEarlierOne
          ? "Blocked"
          : (stuckMessages.get(messageId) ?? stuckOnTheThreadsModel),
      owed,
      openRunId,
      confirms: session?.reportsSteerAcceptance === true,
      declined:
        active !== undefined && session === undefined
          ? new Set(["no live session"])
          : active !== undefined && refused?.attemptId === active.activeAttemptId
            ? refused.ids
            : new Set<string>(),
      appliesModelLater: (model) =>
        appliesLater.some((selection) => modelSelectionsEqual(selection, model)),
      oneLine: true,
      leftOut,
      groups,
      waitingKeepsItsModel: true,
    } satisfies OwnerKnown & Pick<Known, "openRunId"> & { readonly plan: typeof plan };
  });

  const ask = (threadId: ThreadId, facts: Facts, event: OwnerEvent) =>
    stepOwner({ state: facts.state, event }).pipe(Effect.tapError(logCoreError(threadId)));

  const readOwed = Effect.fnUntraced(function* (threadId: ThreadId, waiting: number) {
    const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: waiting + 20,
    });
    const ran = runs.filter(({ status }) => status !== "queued");
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageRunIds: ran.map(({ id }) => id),
      messageRoles: ["user"],
    });
    const written = new Set(
      messages.filter(nukoIsOwnerMessage).flatMap(({ runId }) => runId ?? []),
    );
    const last = ran
      .toSorted((left, right) => left.ordinal - right.ordinal)
      .findLast((run) => nukoTurnRunIds(ran, run).some((id) => written.has(id)));
    if (last === undefined) return NOBODY_WAITS;
    const open = yield* deps.openOwnerMessages(threadId, ran, last).pipe(failsFor(threadId));
    const toldAt = thread.botConfig?.messagedAt;
    const toldLater =
      toldAt !== undefined &&
      last.completedAt !== null &&
      Date.parse(toldAt) > DateTime.toEpochMillis(last.completedAt);
    if (open.length === 0 || toldLater) return NOBODY_WAITS;
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
      turnItemRunIds: [last.id],
    });
    const wasStoppedByTheOwner = turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled" &&
        nukoIsOwnersOwnStop(item),
    );
    return {
      owed: wasStoppedByTheOwner ? ("Stopped" as const) : ("Yes" as const),
      openRunId: last.id,
    };
  });

  const tellOwnerStillWaits = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const told = yield* projectionStore.getTurnItem({
      threadId,
      itemId: derive.runSignalTurnItem({ runId, signal: NUKO_UNANSWERED_SIGNAL }),
    });
    if (told === null) yield* deps.showOpenOwnerMessages(threadId, runId).pipe(failsFor(threadId));
  });

  const lookLater = (
    threadId: ThreadId,
    why: string,
    delayMs: number,
    options?: NukoAdvance,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const key = `${threadId} ${why}`;
      if (armed.has(key)) return Effect.void;
      armed.add(key);
      return Effect.sleep(delayMs).pipe(
        Effect.ensuring(Effect.sync(() => armed.delete(key))),
        Effect.andThen(
          deps.withLock(
            threadId,
            Effect.flatMap(decidesFor(threadId), (isOn) =>
              isOn ? advance(threadId, options) : deps.moveOnWithoutTheCore(threadId),
            ),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not look at a Bot's line again", { threadId, cause }).pipe(
            Effect.andThen(
              options?.nukoUnreadInRunId === undefined
                ? Effect.void
                : lookLater(threadId, why, LOOK_AGAIN_MS, options),
            ),
          ),
        ),
        FiberSet.run(looks),
        Effect.asVoid,
      );
    });

  const join = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    target: OrchestrationV2Run,
  ) {
    return yield* deps
      .dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make(
          `${JOIN_COMMAND}${run.id}:${target.id}:${target.activeAttemptId ?? ""}`,
        ),
        threadId,
        queuedRunId: run.id,
        targetRunId: target.id,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("A waiting message could not join the running turn", {
            threadId,
            runId: run.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  const carryOut = Effect.fnUntraced(function* (
    threadId: ThreadId,
    step: OwnerStep,
    facts: Facts,
    { openRunId }: Pick<Known, "openRunId">,
    options: NukoAdvance | undefined,
  ) {
    const { runs } = yield* readRuns(threadId, []);
    const now = yield* DateTime.now;
    const rows = lineRows(step, facts, runs, now, deps);
    if (rows.length > 0)
      yield* deps.write(rows.map((run) => runUpdated(run, now))).pipe(failsFor(threadId));
    const runOf = (id: number) =>
      runs.find(
        ({ status, userMessageId }) =>
          status === "queued" && userMessageId === facts.messageIds[id - 1],
      );
    let hasStarted = false;
    for (const { kind, id, why } of step.actions) {
      if (kind === "LookLater") {
        if (why !== "Limit") {
          yield* lookLater(threadId, "again", LOOK_AGAIN_MS);
          continue;
        }
        const limited = yield* readRows(threadId, {});
        const waiting = limited.runs.filter(
          (run) => run.status === "queued" && run.queueHeld !== true,
        );
        const resets = yield* Effect.forEach(waiting, (run) =>
          limitOf(limited, deps.modelOf(limited, run)),
        );
        const next = Math.min(
          ...resets.flatMap((limit) => (limit === undefined ? [] : [Date.parse(limit.resetAt)])),
        );
        yield* lookLater(
          threadId,
          `limit ${next}`,
          Number.isFinite(next)
            ? Math.max(1_000, next - DateTime.toEpochMillis(now) + 1_000)
            : LOOK_AGAIN_MS,
        );
      }
      if (kind === "Join") {
        const target = runs.findLast(isActiveRun);
        const run = runOf(id);
        if (target === undefined || run === undefined) continue;
        if (yield* join(threadId, run, target)) return true;
        yield* lookLater(threadId, "again", LOOK_AGAIN_MS);
        return false;
      }
      if (kind === "OwnerStillWaits" && openRunId !== undefined)
        yield* tellOwnerStillWaits(threadId, openRunId);
      if (kind === "Start" && !hasStarted) {
        hasStarted = true;
        const [first, ...along] = step.actions.flatMap((action) =>
          action.kind === "Start" ? (runOf(action.id) ?? []) : [],
        );
        if (first === undefined) continue;
        const wasStale = yield* deps
          .start(
            threadId,
            first.id,
            along.map((run) => run.id),
            options,
          )
          .pipe(failsFor(threadId));
        if (wasStale === true) yield* lookLater(threadId, "stale", 0);
      }
    }
    return false;
  });

  const putBack = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    handOversAreOver: boolean,
  ) {
    const rows = yield* readRows(threadId, { ended: runId });
    const run = rows.runs.find(({ id }) => id === runId);
    if (run === undefined) return;
    const facts = ownerFacts(rows, yield* know(rows), { ended: runId });
    const opensTogether = facts.state.msgs.filter(({ place }) => place === "Opens").length > 1;
    const stillOut: Array<Message> = [];
    for (const msg of facts.state.msgs) {
      const messageId = facts.messageIds[msg.id - 1]!;
      const message = rows.messages.find(({ id }) => id === messageId);
      if (msg.place === "Waiting" || message === undefined) continue;
      if (
        !handOversAreOver &&
        msg.place === "Joins" &&
        (yield* effectOutbox.listUnsettledSteerEffectIds(threadId, message.id)).length > 0
      )
        continue;
      const opened = msg.place === "Opens" ? run : undefined;
      const openedTogether = opensTogether
        ? rows.turnItems.find(({ id }) => id === derive.userTurnItem({ messageId: message.id }))
        : undefined;
      yield* deps
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:unread-steer:${run.id}:${message.id}`),
          threadId,
          messageId: message.id,
          steerFollowUpOfRunId: run.id,
          text: message.text,
          ...(message.context ? { context: message.context } : {}),
          attachments: message.attachments,
          ...(message.delegatedCompletion === undefined
            ? {}
            : { delegatedCompletion: message.delegatedCompletion }),
          ...(message.notification === undefined ? {} : { notification: message.notification }),
          dispatchMode: { type: "queue_after_active" },
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
          ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
          ...nukoCopyBotTurn(
            openedTogether?.type === "user_message"
              ? { ...message, nukoAnswerBy: openedTogether.nukoAnswerBy }
              : message,
          ),
          ...(opened?.explicitQueue === true ? { explicitQueue: true as const } : {}),
          ...(opened?.nukoOwnTurnFrom === undefined
            ? {}
            : { nukoOwnTurnFrom: opened.nukoOwnTurnFrom }),
          ...(opened?.freshContext === true && message.nukoCutsByAgents === undefined
            ? { freshContext: true }
            : {}),
          ...(opened?.outputSchema === undefined ? {} : { outputSchema: opened.outputSchema }),
          ...(opened?.nukoAutoBotReply === true ? { nukoAutoBotReply: true as const } : {}),
          ...(opened?.nukoHolder === undefined ? {} : { nukoHolder: opened.nukoHolder }),
        })
        .pipe(
          Effect.andThen(
            forgetLaterNotice(deps.sql, threadId, `${LEFT_BEHIND}${message.id}`).pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not put an unread message back in line", {
              threadId,
              messageId,
              cause,
            }).pipe(
              Effect.andThen(Effect.sync(() => void stillOut.push(message))),
              Effect.andThen(
                lookLater(threadId, `unread ${run.id}`, LOOK_AGAIN_MS, {
                  nukoUnreadInRunId: run.id,
                }),
              ),
            ),
          ),
        );
      if (opened !== undefined) yield* tellOpeningFailed(threadId, run, message.id);
    }
    if (stillOut.length === 0) {
      leftBehind.delete(runId);
      return;
    }
    const left = countTry(threadId, runId, DateTime.toEpochMillis(yield* DateTime.now));
    if (left.tries < TRIES_TO_PUT_BACK) return;
    const newlyNoted = yield* Effect.forEach(
      stillOut.filter((message) => nukoIsOwnerMessage(message) && !left.noted.has(message.id)),
      (message) => noteForTheBot(threadId, message),
    );
    leftBehind.set(runId, { ...left, noted: new Set([...left.noted, ...newlyNoted.flat()]) });
  });

  const tellOpeningFailed = Effect.fnUntraced(function* (
    threadId: ThreadId,
    failed: OrchestrationV2Run,
    messageId: MessageId,
  ) {
    const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: 20,
    });
    const tries = runs.filter(({ userMessageId }) => userMessageId === messageId);
    const waiting = tries.find(({ status }) => status === "queued");
    if (waiting === undefined || failed.status !== "failed") return;
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["error"],
      turnItemRunIds: tries.map(({ id }) => id),
    });
    const errors = turnItems.flatMap((item) => (item.type === "error" ? [item] : []));
    const now = yield* DateTime.now;
    const saysNothing = !errors.some(({ runId }) => runId === failed.id);
    if (waiting.queueHeld === true && saysNothing)
      yield* deps.nextItemOrdinal(thread).pipe(
        Effect.flatMap((ordinal) => deps.write([nukoGaveUpEvent(waiting, ordinal, now)])),
        failsFor(threadId),
      );
    const earlier = errors.filter(({ runId }) => runId !== failed.id);
    if (earlier.length === 0) return;
    yield* deps
      .write(
        earlier.map(({ failure, type: _type, ...item }) => ({
          type: "turn-item.updated" as const,
          threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          providerInstanceId: failed.providerInstanceId,
          occurredAt: now,
          payload: {
            ...item,
            status: "completed" as const,
            updatedAt: now,
            type: "system_notice" as const,
            title: "The agent could not be started",
            message: failure.message,
          },
        })),
      )
      .pipe(failsFor(threadId));
  });

  const putBackUnread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message", "notification"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    yield* Effect.forEach(turnItems.filter(nukoCameWithTheStart), deps.markReadWithTheStart, {
      discard: true,
    });
    const left = new Set(turnItems.filter(nukoIsUnread).flatMap(({ runId }) => runId ?? []));
    if (left.size === 0) return;
    const { runs } = yield* readRuns(threadId, [...left]);
    const settled = new Set(
      (yield* deps.awaitingCapture(runs)).filter((run) => !isActiveRun(run)).map(({ id }) => id),
    );
    puttingBack.add(threadId);
    yield* Effect.forEach(
      [...left].filter((id) => settled.has(id)),
      (id) => putBack(threadId, id, runIds !== undefined),
      { discard: true },
    ).pipe(Effect.ensuring(Effect.sync(() => puttingBack.delete(threadId))));
  });

  const putBackAfterACrash = Effect.fn("Nuko.putBackAfterACrash")(function* (threadId: ThreadId) {
    const { runs } = yield* readRuns(threadId, []);
    const latest = latestExecutedRun(runs);
    const wasTheCores = latest?.completedAt != null && latest.nukoInLine === true;
    if (!wasTheCores || runs.some(isActiveRun)) return;
    if (yield* effectOutbox.nukoRestartContinuationDue(threadId)) return;
    puttingBack.add(threadId);
    yield* putBack(threadId, latest.id, false).pipe(
      Effect.ensuring(Effect.sync(() => puttingBack.delete(threadId))),
    );
  });

  const lookOnceItCanGoOn = Effect.fnUntraced(function* (
    rows: OwnerRows,
    plan: "backup" | "limit" | undefined,
    { state }: Facts,
  ) {
    const threadId = rows.thread.id;
    const latest = latestExecutedRun(rows.runs);
    if (plan === "limit" && latest !== null) {
      const resetAt = latestRootProviderFailure(latest, rows.turnItems)?.resetAt;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (resetAt != null)
        yield* lookLater(
          threadId,
          `resume ${latest.id}`,
          Math.max(0, Date.parse(resetAt) - now) + LATE_RESUME_MS + 1_000,
        );
    }
    if (state.msgs.some(({ held, stuck }) => held === "No" && stuck === "Blocked"))
      yield* lookLater(threadId, "blocked", LOOK_AGAIN_MS);
  });

  const notContinued = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options: NukoAdvance | undefined,
  ) {
    const rows = yield* readRows(threadId, {});
    if (rows.runs.some(isActiveRun)) return yield* look(threadId, options);
    const known = yield* know(rows);
    const facts = ownerFacts(rows, { ...known, resuming: true });
    const step = yield* ask(threadId, facts, { kind: "ResumeFailed" });
    return yield* carryOut(threadId, step, facts, known, options);
  });

  const turnEnded = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    options: NukoAdvance | undefined,
  ) {
    const rows = yield* readRows(threadId, { ended: run.id });
    const how = endedHow(run, rows.turnItems);
    if (how === "Failed" && mayUseBackup(rows) && backupPlans.get(threadId)?.runId !== run.id) {
      backupPlans.set(threadId, { runId: run.id, isOver: false });
      yield* lookLater(threadId, `backup ${run.id}`, LOOK_AGAIN_MS, {
        nukoNotContinuedRunId: run.id,
      });
    }
    const known = yield* know(rows);
    const facts = ownerFacts(rows, known, { ended: run.id });
    yield* lookOnceItCanGoOn(rows, known.plan, facts);
    const opener = rows.messages.find(({ id }) => id === run.userMessageId);
    const isRepeated = run.status === "failed" && opener?.runId !== run.id;
    const step =
      how === undefined || isRepeated
        ? undefined
        : yield* ask(threadId, facts, {
            kind: "Ended",
            run: run.ordinal,
            how,
            ...(known.plan === undefined ? {} : { more: true }),
          }).pipe(Effect.option);
    if (facts.state.msgs.some((msg) => msg.place !== "Waiting")) {
      puttingBack.add(threadId);
      yield* putBack(threadId, run.id, options?.endedRunId === run.id).pipe(
        Effect.ensuring(Effect.sync(() => puttingBack.delete(threadId))),
      );
      if (run.status === "interrupted") yield* tellOwnerStillWaits(threadId, run.id);
    }
    if (isStillTried(threadId) || (step === undefined && !isRepeated))
      return yield* look(threadId, options);
    if (step === undefined || Option.isNone(step)) {
      yield* lookLater(threadId, "again", LOOK_AGAIN_MS);
      return false;
    }
    const resumesNot = step.value.actions.some(({ kind }) => kind === "Resume") && !known.resuming;
    return yield* resumesNot
      ? notContinued(threadId, options)
      : carryOut(threadId, step.value, facts, known, options);
  });

  const look = Effect.fnUntraced(function* (threadId: ThreadId, options: NukoAdvance | undefined) {
    const opening = options?.nukoRunsRunId;
    const rows = yield* readRows(threadId, { opening });
    const isQuiet = !rows.runs.some((run) => run.status === "queued" || isActiveRun(run));
    if (!isQuiet && !rows.runs.some(({ status }) => status === "queued")) return false;
    const known = yield* know(rows);
    const facts = ownerFacts(rows, known, { opening });
    yield* lookOnceItCanGoOn(rows, known.plan, facts);
    const selected =
      options?.queuedRunId === undefined
        ? undefined
        : rows.runs.find(({ id }) => id === options.queuedRunId);
    const id = facts.messageIds.indexOf(selected?.userMessageId ?? "") + 1;
    const by = options?.nukoNotTheOwner === true ? "Other" : "Owner";
    const event: OwnerEvent =
      opening !== undefined
        ? { kind: "Runs", run: facts.state.run }
        : options?.userStarted === true
          ? id > 0
            ? { kind: "SendNow", id, by }
            : { kind: "Release", by }
          : { kind: facts.state.turn === "Idle" ? "Restarted" : "Look" };
    const step = yield* ask(threadId, facts, event);
    return yield* carryOut(threadId, step, facts, known, options);
  });

  const tellWhoWaits = Effect.fn("Nuko.tellWhoWaits")(function* (
    threadId: ThreadId,
    endedRunId?: RunId,
  ) {
    if (endedRunId !== undefined) {
      const ended = yield* readRows(threadId, { ended: endedRunId });
      const { state } = ownerFacts(ended, yield* know(ended), { ended: endedRunId });
      const isPutBack = state.msgs.every(({ place }) => place === "Waiting");
      if (isPutBack) yield* tellOwnerStillWaits(threadId, endedRunId);
    }
    const rows = yield* readRows(threadId, {});
    const known = yield* know(rows);
    if (known.owed !== "Yes" || known.openRunId === undefined) return;
    const facts = ownerFacts(rows, known);
    if (facts.state.turn !== "Idle") return;
    const { actions } = yield* ask(threadId, facts, { kind: "Restarted" });
    if (actions.some(({ kind }) => kind === "OwnerStillWaits"))
      yield* tellOwnerStillWaits(threadId, known.openRunId);
  });

  const advance = Effect.fn("Nuko.advanceOwnerTurn")(function* (
    threadId: ThreadId,
    options: NukoAdvance | undefined,
  ) {
    if (puttingBack.has(threadId)) return;
    if (options?.nukoUnreadInRunId !== undefined) {
      puttingBack.add(threadId);
      yield* putBack(threadId, options.nukoUnreadInRunId, true).pipe(
        Effect.ensuring(Effect.sync(() => puttingBack.delete(threadId))),
      );
    }
    const endedId = options?.endedRunId ?? options?.failedRunId;
    const { runs } =
      endedId !== undefined || options?.latestRunEnded === true
        ? yield* readRuns(threadId, endedId === undefined ? [] : [endedId])
        : { runs: [] };
    const ended =
      endedId === undefined ? latestExecutedRun(runs) : runs.find(({ id }) => id === endedId);
    const isNews = ended != null && ended.status !== "queued" && !runs.some(isActiveRun);
    if (
      isNews &&
      ended.status === "completed" &&
      nukoContinues(ended) === undefined &&
      !runs.some(({ status }) => status === "queued")
    ) {
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [ended.id],
        turnItemTypes: ["user_message", "notification"],
        turnItemStatuses: ["pending"],
      });
      const nothingIsLeftToDo = turnItems.length === 0;
      if (nothingIsLeftToDo) return;
    }
    const plan = backupPlans.get(threadId);
    const declined = options?.nukoNotContinuedRunId;
    const isNotContinued = plan !== undefined && !plan.isOver && plan.runId === declined;
    if (declined !== undefined) backupPlans.set(threadId, { runId: declined, isOver: true });
    const moveOn = Effect.gen(function* () {
      let anotherCanJoin = yield* isNotContinued
        ? notContinued(threadId, undefined)
        : isNews
          ? turnEnded(threadId, ended, options)
          : look(threadId, options);
      while (anotherCanJoin) anotherCanJoin = yield* look(threadId, undefined);
    });
    yield* moveOn.pipe(
      Effect.catchTags({ NukoCoreError: () => lookLater(threadId, "again", LOOK_AGAIN_MS) }),
    );
  });

  const dropBackupPlan = (threadId: ThreadId) => {
    const plan = backupPlans.get(threadId);
    if (plan !== undefined) backupPlans.set(threadId, { ...plan, isOver: true });
  };

  const waitsAtTheEnd = (runs: ReadonlyArray<OrchestrationV2Run>) =>
    ({
      place: runs.length === 0 ? "start" : "wait",
      waitsFor: "turn",
      held: "No",
      tries: 0,
      queuePosition: undefined,
      frees: new Set<RunId>(),
      stops: undefined,
      dropsResume: false,
    }) satisfies NukoOwnerPlan;

  const place = Effect.fn("Nuko.placeMessage")(function* (
    command: Dispatch & { readonly steerFollowUpOfRunId?: RunId | undefined },
    thread: OrchestrationV2AppThread,
    given: {
      readonly modelSelection: ModelSelection;
      readonly askingProviderThreadId: Message["askingProviderThreadId"];
      readonly delegatedCompletion: Message["delegatedCompletion"];
      readonly mayJoin: boolean;
      readonly stopsForGoal: boolean;
    },
  ) {
    const { threadId, messageId, steerFollowUpOfRunId: sourceId } = command;
    const source =
      sourceId === undefined ? undefined : yield* projectionStore.getRun(threadId, sourceId);
    const back = source !== undefined && !isActiveRun(source) ? { ended: source.id } : {};
    const rows: OwnerRows = {
      ...(yield* readRows(
        threadId,
        back,
        source === undefined ? [] : [source.id],
        command.nukoAutoBotReply === true ? command : undefined,
      ).pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.succeed(emptyRows(thread)),
        }),
      )),
      thread,
    };
    const running = rows.runs.findLast(isActiveRun);
    const asked = ownerWant(command, given.mayJoin);
    const isGoal = command.deliveryIntent !== "restart" && parseGoalCommand(command) !== null;
    const want = !isGoal ? asked : given.stopsForGoal ? "Stop" : asked === "Stop" ? "Now" : asked;
    const known = yield* know(rows, {
      messageId,
      names: command.modelSelection,
      runsOn: given.modelSelection,
      wantsToStop: source === undefined && want === "Stop",
    });
    const facts = ownerFacts(rows, known, back);

    if (source !== undefined) {
      const id = facts.messageIds.indexOf(messageId) + 1;
      const isRefused = isActiveRun(source);
      if (isRefused) {
        const refused = refusals.get(threadId);
        const ids = refused?.attemptId === source.activeAttemptId ? refused.ids : new Set<string>();
        refusals.set(threadId, { attemptId: source.activeAttemptId, ids: ids.add(messageId) });
      }
      const how = endedHow(source, rows.turnItems);
      const step = yield* ask(
        threadId,
        facts,
        isRefused
          ? { kind: "Declined", id, run: facts.state.run }
          : how === undefined
            ? { kind: "Restarted" }
            : {
                kind: "Ended",
                run: facts.state.run,
                how,
                ...(known.plan === undefined ? {} : { more: true }),
              },
      ).pipe(Effect.option);
      const msg = Option.getOrUndefined(step)?.state.msgs.find((candidate) => candidate.id === id);
      if (Option.isNone(step) || msg === undefined)
        return {
          ...waitsAtTheEnd(rows.runs),
          place: "wait",
        } satisfies NukoOwnerPlan;
      return {
        ...waitsAtTheEnd(rows.runs),
        place: "wait",
        waitsFor: msg.want === "Own" || msg.want === "Next" ? undefined : "turn",
        held: msg.held,
        tries: msg.tries,
        queuePosition: positionOf(messageId, waitingIds(step.value, facts), rows.runs),
      } satisfies NukoOwnerPlan;
    }

    if (facts.messageIds.includes(messageId))
      return { ...waitsAtTheEnd(rows.runs), place: "known" } satisfies NukoOwnerPlan;
    const now = yield* DateTime.now;
    const message = {
      ...command,
      id: messageId,
      runId: null,
      nodeId: null,
      role: "user",
      streaming: false,
      createdAt: now,
      updatedAt: now,
      askingProviderThreadId: given.askingProviderThreadId,
      delegatedCompletion: given.delegatedCompletion,
    } as Message;
    const event = facts.arrives(message, {
      freshContext: command.freshContext,
      outputSchema: command.outputSchema,
      nukoAutoBotReply: command.nukoAutoBotReply === true ? true : undefined,
      modelSelection: command.modelSelection,
      nukoOwnTurnFrom: command.nukoOwnTurnFrom,
      want,
    });
    const answer = yield* ask(threadId, facts, event).pipe(Effect.option);
    if (Option.isNone(answer)) {
      yield* lookLater(threadId, "again", LOOK_AGAIN_MS);
      return waitsAtTheEnd(rows.runs);
    }
    const { actions, state } = answer.value;
    if (actions.some(({ kind }) => kind === "DropResume")) dropBackupPlan(threadId);
    const id = facts.messageIds.indexOf(messageId) + 1;
    const moves = actions.filter(({ kind }) => kind === "Start" || kind === "Join");
    const goesNow = moves[0]?.id === id ? moves[0].kind : undefined;
    const wait = actions.find((action) => action.kind === "Wait" && action.id === id);
    const line = state.msgs.flatMap((msg) =>
      msg.place === "Waiting" || msg.id === id || moves.some((move) => move.id === msg.id)
        ? [facts.messageIds[msg.id - 1]!]
        : [],
    );
    return {
      place: goesNow === "Start" ? "start" : goesNow === "Join" ? "join" : "wait",
      waitsFor:
        want === "Own" || want === "Next"
          ? undefined
          : wait?.why === "Resuming" && known.plan !== undefined
            ? known.plan === "limit"
              ? "limit"
              : "turn"
            : wait?.why === "Starting" && state.takes === "Nothing"
              ? "turn"
              : ((wait === undefined ? "starting" : WAITS_FOR[wait.why]) ?? "turn"),
      held: state.msgs.find((msg) => msg.id === id)?.held ?? "No",
      tries: 0,
      queuePosition: positionOf(messageId, line, rows.runs),
      frees: new Set(
        actions.flatMap((action) => {
          const freed = facts.messageIds[action.id - 1];
          const run = rows.runs.find(
            ({ status, userMessageId }) => status === "queued" && userMessageId === freed,
          );
          return action.kind === "Free" && run !== undefined ? [run.id] : [];
        }),
      ),
      stops: actions.some(({ kind }) => kind === "StopTurn") ? running?.id : undefined,
      dropsResume: actions.some(({ kind }) => kind === "DropResume"),
    } satisfies NukoOwnerPlan;
  });

  const heldByStop = Effect.fnUntraced(function* (threadId: ThreadId, by: "Owner" | "Other") {
    const rows = yield* readRows(threadId, {});
    const facts = ownerFacts(rows, yield* know(rows));
    const step = yield* ask(threadId, facts, { kind: "StopPressed", run: facts.state.run, by });
    if (step.actions.some(({ kind }) => kind === "DropResume")) dropBackupPlan(threadId);
    return lineRows(step, facts, rows.runs, yield* DateTime.now, deps);
  });

  const released = Effect.fnUntraced(function* (
    threadId: ThreadId,
    by: "Owner" | "Other",
    queuedRunId: RunId | undefined,
  ) {
    const rows = yield* readRows(threadId, {});
    const facts = ownerFacts(rows, yield* know(rows));
    const run = rows.runs.find(({ id }) => id === queuedRunId);
    const id = facts.messageIds.indexOf(run?.userMessageId ?? "") + 1;
    const step = yield* ask(
      threadId,
      facts,
      id > 0 ? { kind: "SendNow", id, by } : { kind: "Release", by },
    );
    return lineRows(step, facts, rows.runs, yield* DateTime.now, deps);
  });

  const sendNow = Effect.fnUntraced(function* (
    threadId: ThreadId,
    queuedRunId: RunId,
    by: "Owner" | "Other",
  ) {
    const rows = yield* readRows(threadId, {});
    const facts = ownerFacts(rows, { ...(yield* know(rows)), waitingKeepsItsModel: false });
    const run = rows.runs.find(({ id }) => id === queuedRunId);
    const id = facts.messageIds.indexOf(run?.userMessageId ?? "") + 1;
    const step = yield* ask(threadId, facts, { kind: "SendNow", id, by });
    const changed = lineRows(step, facts, rows.runs, yield* DateTime.now, deps);
    const joins = step.actions.some((action) => action.kind === "Join" && action.id === id);
    const wait = step.actions.find((action) => action.kind === "Wait" && action.id === id);
    const isNext = facts.state.msgs.find((msg) => msg.id === id)?.want === "Next";
    const isNew =
      run !== undefined &&
      ((by === "Owner" && run.nukoGoesAlone !== true) ||
        (!isNext && run.nukoWaitsFor === undefined));
    const waitsForTheOwner = step.actions.some(
      ({ kind, why }) => kind === "Refuse" && why === "Owner",
    );
    if (joins || wait === undefined || !isNew) return { joins, waitsForTheOwner, rows: changed };
    const named: OrchestrationV2Run = {
      ...(changed.find((row) => row.id === run.id) ?? run),
      ...(by === "Owner" ? { nukoGoesAlone: true as const } : {}),
      ...(isNext ? {} : { nukoWaitsFor: WAITS_FOR[wait.why] ?? ("turn" as const) }),
    };
    return {
      joins,
      waitsForTheOwner,
      rows: [...changed.filter((row) => row.id !== run.id), named],
    };
  });

  return {
    decides,
    decidesFor,
    advance,
    place,
    putBackUnread,
    putBackAfterACrash,
    heldByStop,
    released,
    sendNow,
    tellWhoWaits,
  };
});
