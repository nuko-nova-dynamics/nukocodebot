import { EventId, type MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isBotChatReplyInput,
  isBotRestartBackgroundWorkNoticeMessage,
} from "@t3tools/contracts/bots";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoAskingRun } from "@t3tools/contracts/nuko/botTurnNote";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { nukoQuestionAnswerQuestionId } from "@t3tools/shared/nuko/chatCards";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { askedOffTheRecord } from "./botChat/heldCards.ts";
import {
  nukoAnswersThisTurn,
  nukoAsksQuestion,
  nukoAsksSomething,
  nukoContinues,
  nukoTurnRunIds,
} from "./botChat/sharedTurn.ts";
import { ownerOrderedWorkBehind } from "./constitution/carriedOrder.ts";
import { NUKO_CARD_ANSWERED_PREFIX } from "./notifications/messagedKind.ts";
import { readNukoChatRunIds } from "./nukoChatRunIds.ts";
import { nukoIsFromOwner } from "./shownTexts.ts";

type Visibility = NonNullable<OrchestrationV2Run["nukoVisibility"]>;
type RunEvent = Extract<OrchestrationV2DomainEvent, { type: "run.created" | "run.updated" }>;
type ItemEvent = Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>;

interface Held {
  readonly visibility: Visibility;
  readonly ownerWaits: boolean;
  readonly byCardOnly: boolean;
  readonly askingRuns: ReadonlyArray<NukoAskingRun>;
  readonly mixedWork: boolean;
  readonly ownerSeesFinalOnly?: boolean;
}

const sameAskers = (sources: ReadonlyArray<Pick<Held, "askingRuns">>) =>
  new Set(
    sources.map(({ askingRuns }) =>
      [...new Set(askingRuns.map((asking) => asking.botThreadId))].toSorted().join(" "),
    ),
  ).size <= 1;

const ORDER: ReadonlyArray<Visibility> = ["private", "owner_final_only", "owner"];
const highest = (values: ReadonlyArray<Visibility>): Visibility =>
  ORDER[Math.max(0, ...values.map((value) => ORDER.indexOf(value)))]!;

const showByCardOnly = (
  sources: ReadonlyArray<Pick<Held, "visibility" | "ownerWaits" | "byCardOnly">>,
) => {
  const showing = sources.filter((source) => source.visibility !== "private" || source.ownerWaits);
  return showing.length > 0 && showing.every((source) => source.byCardOnly);
};

const LATEST_RUNS = 100;

const ENDED: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const nukoUniqueAskingRuns = (
  askingRuns: ReadonlyArray<NukoAskingRun>,
): ReadonlyArray<NukoAskingRun> => [
  ...new Map(askingRuns.map((run) => [`${run.botThreadId} ${run.originRunId}`, run])).values(),
];

const isRunEvent = (event: OrchestrationV2DomainEvent): event is RunEvent =>
  event.type === "run.created" || event.type === "run.updated";

const isInput = (item: OrchestrationV2TurnItem) =>
  item.runId !== null &&
  (item.type === "user_input_request"
    ? item.questionAnswer !== undefined && item.responseMode !== "message"
    : (item.type === "user_message" || item.type === "notification") &&
      item.status === "completed");

const isInputEvent = (event: OrchestrationV2DomainEvent): event is ItemEvent =>
  event.type === "turn-item.updated" && isInput(event.payload);

const withVisibility = (
  run: OrchestrationV2Run,
  { visibility, ownerWaits, byCardOnly, askingRuns, mixedWork, ownerSeesFinalOnly }: Held,
): OrchestrationV2Run => {
  const {
    nukoAskingRuns: _askingRuns,
    nukoMixedWork: _mixedWork,
    nukoOwnerJoinedItemId: _joined,
    nukoOwnerWaits: _ownerWaits,
    nukoShowsByCardOnly: _byCardOnly,
    ...rest
  } = run;
  const waiting = nukoUniqueAskingRuns(askingRuns);
  return {
    ...rest,
    nukoVisibility: visibility,
    ...(ownerWaits && visibility === "private" ? { nukoOwnerWaits: true as const } : {}),
    ...(byCardOnly ? { nukoShowsByCardOnly: true as const } : {}),
    ...(waiting.length === 0 ? {} : { nukoAskingRuns: waiting }),
    ...(mixedWork ? { nukoMixedWork: true as const } : {}),
    ...(ownerSeesFinalOnly ? { nukoMixedOriginWake: true as const } : {}),
  };
};

export const makeNukoRunVisibility = (
  sql: SqlClient.SqlClient,
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadRecords" | "findThread"
  >,
) => {
  const bots = new Map<ThreadId, boolean>();
  const undecidedInputs = new Set<OrchestrationV2TurnItem["id"]>();

  const stamp = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
    if (!events.some((event) => isRunEvent(event) || isInputEvent(event))) return events;

    const runs = new Map<RunId, OrchestrationV2Run>();
    const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
    const created = new Set<ThreadId>();
    for (const event of events) {
      if (event.type === "message.updated") messages.set(event.payload.id, event.payload);
      if (event.type !== "thread.created") continue;
      created.add(event.threadId);
      bots.set(event.threadId, nukoIsBot(event.payload, true));
    }

    const isBot = Effect.fnUntraced(function* (threadId: ThreadId) {
      const known = bots.get(threadId);
      if (known !== undefined) return known;
      const bot = nukoIsBot(yield* projections.findThread(threadId), true);
      if (bots.size >= 2_000) bots.clear();
      bots.set(threadId, bot);
      return bot;
    });
    const readRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
      const known = runs.get(runId);
      if (known !== undefined || created.has(threadId)) return known;
      const stored = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      return stored.runs.find((run) => run.id === runId);
    });
    const storedOn = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
      const run = yield* readRun(threadId, runId);
      if (run === undefined) return [];
      const visibility: Visibility =
        run.nukoVisibility === undefined
          ? (yield* readNukoChatRunIds(sql, threadId, [runId])).length > 0
            ? "owner"
            : "private"
          : run.nukoOwnerJoinedItemId === undefined
            ? run.nukoVisibility
            : "owner";
      return [
        {
          visibility,
          ownerWaits: run.nukoOwnerWaits === true,
          byCardOnly: run.nukoShowsByCardOnly === true,
          askingRuns: run.nukoAskingRuns ?? [],
          mixedWork: run.nukoMixedWork === true,
          ownerSeesFinalOnly: run.nukoOwnerWaits === true && run.nukoMixedOriginWake === true,
        } satisfies Held,
      ];
    });
    const handedOnBy = (threadId: ThreadId, runId: RunId) =>
      storedOn(threadId, runId).pipe(
        Effect.map((found) =>
          found.map((source) =>
            source.ownerWaits
              ? {
                  ...source,
                  visibility: source.ownerSeesFinalOnly
                    ? ("owner_final_only" as const)
                    : ("owner" as const),
                }
              : source,
          ),
        ),
      );

    const fromTheAskingRunOn = Effect.fnUntraced(function* (threadId: ThreadId, askedIn: RunId) {
      const rows = yield* sql<{ readonly runId: RunId }>`
        WITH RECURSIVE turn(run_id, ordinal, status) AS (
          SELECT run_id, ordinal, status FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${askedIn}
          UNION
          SELECT later.run_id, later.ordinal, later.status
          FROM turn
          JOIN orchestration_v2_projection_runs AS later
            ON later.thread_id = ${threadId} AND later.ordinal > turn.ordinal
            AND turn.status <> 'completed'
            AND turn.run_id = COALESCE(
              json_extract(later.payload_json, '$.restartContinuationOfRunId'),
              json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
              json_extract(later.payload_json, '$.manualContinuationOfRunId')
            )
        )
        SELECT run_id AS "runId" FROM turn
      `;
      return rows.map(({ runId }) => runId);
    });

    const answersCardOfOwnersWork = Effect.fnUntraced(
      function* (threadId: ThreadId, message: OrchestrationV2ConversationMessage) {
        const questionId = nukoQuestionAnswerQuestionId(message.id);
        if (questionId === null) return false;
        const [card] = yield* sql<{
          readonly askedIn: RunId | null;
          readonly askedAt: string;
          readonly worker: string | null;
        }>`
          SELECT asked_run_id AS "askedIn", created_at AS "askedAt",
            json_extract(source_json, '$.threadId') AS worker
          FROM nuko_bot_questions
          WHERE question_id = ${questionId} AND bot_thread_id = ${threadId}
        `;
        if (card === undefined || card.askedIn === null) return false;
        const askedRun = yield* readRun(threadId, card.askedIn);
        if (askedRun === undefined) return false;
        const askedOrLater = yield* fromTheAskingRunOn(threadId, askedRun.id);
        const { messages: asking } = yield* projections.getThreadRecords(threadId, ["messages"], {
          messageRunIds: [...new Set([...(yield* turnOf(threadId, askedRun)), ...askedOrLater])],
          messageRoles: ["user"],
        });
        if (yield* askedOffTheRecord(sql, threadId, card.askedAt, asking)) return false;
        const turn = (yield* Effect.forEach(askedOrLater, (runId) =>
          handedOnBy(threadId, runId),
        )).flat();
        return (
          turn.some(({ visibility }) => visibility !== "private") ||
          (yield* ownerOrderedWorkBehind(sql, threadId, asking, card))
        );
      },
      Effect.catchCause((cause) =>
        Effect.logError("Could not read whose work a card came from.", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );

    const broughtBy = Effect.fnUntraced(function* (
      threadId: ThreadId,
      message: OrchestrationV2ConversationMessage,
      run?: OrchestrationV2Run,
      alreadyWaiting: ReadonlyArray<NukoAskingRun> = [],
    ) {
      const outcome = message.notification?.outcome;
      const background =
        outcome === undefined || outcome === "updated"
          ? undefined
          : run?.backgroundContinuationOfRunId;
      const delegated = message.delegatedCompletion?.parentRunId;
      const askingRuns = message.nukoAskingRuns ?? [];
      const sources = [
        ...(background === undefined ? [] : [background]),
        ...(delegated === undefined ? [] : [delegated]),
        ...askingRuns.flatMap((asking) =>
          asking.botThreadId === threadId ? [asking.originRunId] : [],
        ),
      ];
      const handedOn = (yield* Effect.forEach(sources, (source) =>
        handedOnBy(threadId, source),
      )).flat();
      const stoppedWork = yield* Effect.forEach(message.nukoStoppedWorkOf ?? [], (startedIn) =>
        startedIn === null ? Effect.succeed([]) : handedOnBy(threadId, startedIn),
      );
      const mayBeOwners = stoppedWork.some((startedBy) => startedBy.length === 0);
      const stoppedFor = stoppedWork.flat().map((source) => source.visibility);
      const ownerMayWait = mayBeOwners || highest(stoppedFor) !== "private";
      const written = isBotChatReplyInput(message);
      const visibility =
        written || (yield* answersCardOfOwnersWork(threadId, message))
          ? ("owner" as const)
          : highest(handedOn.map((source) => source.visibility));
      const closingTextGoesToSender = message.nukoAnswerBy === "reply";
      const asks = nukoAsksSomething(threadId, message);
      const told =
        !asks || message.nukoAnswerBy === "tool"
          ? { toldToSend: nukoAsksQuestion(message) ? ("question" as const) : ("other" as const) }
          : {};
      const someoneElseWaits =
        alreadyWaiting.length > 0 || handedOn.some((source) => source.askingRuns.length > 0);
      const senders =
        asks || !someoneElseWaits
          ? askingRuns
              .filter((asking) => asking.botThreadId !== threadId)
              .map((asking) => ({ ...asking, ...told }))
          : [];
      return {
        visibility: closingTextGoesToSender ? "private" : visibility,
        ownerWaits: (closingTextGoesToSender && visibility !== "private") || ownerMayWait,
        ownerSeesFinalOnly:
          ownerMayWait && (mayBeOwners || stoppedFor.some((shown) => shown !== "owner")),
        byCardOnly:
          !written &&
          visibility !== "private" &&
          handedOn.every((source) => source.visibility === "private" || source.byCardOnly),
        askingRuns: [...handedOn.flatMap((source) => source.askingRuns), ...senders],
        mixedWork:
          handedOn.some((source) => source.mixedWork) ||
          !sameAskers(senders.length > 0 ? [...handedOn, { askingRuns: senders }] : handedOn),
      } satisfies Held;
    });

    const waitedIn = Effect.fnUntraced(function* (
      threadId: ThreadId,
      message: OrchestrationV2ConversationMessage,
    ) {
      if (message.notification === undefined || message.delegatedCompletion !== undefined)
        return undefined;
      const { runs: latest } = yield* projections.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: LATEST_RUNS,
      });
      return latest.findLast(
        ({ userMessageId, startedAt, backgroundContinuationOfRunId }) =>
          userMessageId === message.id &&
          startedAt === null &&
          backgroundContinuationOfRunId !== undefined,
      );
    });

    const decide = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
      const { threadId, userMessageId } = run;
      const starter =
        messages.get(userMessageId) ??
        (yield* projections.getThreadRecords(threadId, ["messages"], {
          messageIds: [userMessageId],
        })).messages.find((message) => message.id === userMessageId);
      const onlyReportsStoppedWork =
        run.restartBackgroundWorkOnly === true ||
        (starter !== undefined && isBotRestartBackgroundWorkNoticeMessage(starter));
      const resumed =
        (onlyReportsStoppedWork ? undefined : run.restartContinuationOfRunId) ??
        run.usageLimitContinuationOfRunId ??
        run.manualContinuationOfRunId;
      const waited =
        starter === undefined || run.backgroundContinuationOfRunId !== undefined
          ? undefined
          : yield* waitedIn(threadId, starter);
      const mixedOrigin = [run, waited].some((from) => from?.nukoMixedOriginWake === true);
      const sources = [
        ...(resumed === undefined ? [] : yield* storedOn(threadId, resumed)),
        ...(starter === undefined ? [] : [yield* broughtBy(threadId, starter, waited ?? run)]),
      ];
      const visibility = highest(sources.map((source) => source.visibility));
      return {
        visibility: visibility === "owner" && mixedOrigin ? "owner_final_only" : visibility,
        ownerWaits: sources.some((source) => source.ownerWaits),
        byCardOnly: showByCardOnly(sources),
        askingRuns: sources.flatMap((source) => source.askingRuns),
        mixedWork: mixedOrigin || sources.some((source) => source.mixedWork),
        ownerSeesFinalOnly: sources.some((source) => source.ownerSeesFinalOnly),
      } satisfies Held;
    });

    const stamped = Effect.fnUntraced(function* (
      { payload: run }: RunEvent,
      stored: OrchestrationV2Run | undefined,
    ) {
      if (stored === undefined) {
        if (ENDED.has(run.status)) return run;
        return withVisibility(run, yield* decide(run));
      }
      const starts =
        stored.status === "queued" && run.status !== "queued" && !ENDED.has(run.status);
      const missed =
        stored.nukoVisibility === undefined &&
        run.nukoVisibility === undefined &&
        !ENDED.has(stored.status) &&
        ENDED.has(run.status);
      const now = starts || missed ? [yield* decide(run)] : [];
      const known = [stored.nukoVisibility, run.nukoVisibility].filter(
        (visibility) => visibility !== undefined,
      );
      if (known.length === 0 && now.length === 0) return run;
      return {
        ...withVisibility(run, {
          visibility: highest([...known, ...now.map((source) => source.visibility)]),
          ownerWaits:
            stored.nukoOwnerWaits === true ||
            run.nukoOwnerWaits === true ||
            now.some((source) => source.ownerWaits),
          byCardOnly: showByCardOnly([
            ...[stored, run].map((saved) => ({
              visibility: saved.nukoVisibility ?? ("private" as const),
              ownerWaits: saved.nukoOwnerWaits === true,
              byCardOnly: saved.nukoShowsByCardOnly === true,
            })),
            ...now,
          ]),
          askingRuns: [
            ...(stored.nukoAskingRuns ?? []),
            ...(run.nukoAskingRuns ?? []),
            ...now.flatMap((source) => source.askingRuns),
          ],
          mixedWork:
            stored.nukoMixedWork === true ||
            run.nukoMixedWork === true ||
            now.some((source) => source.mixedWork),
          ownerSeesFinalOnly:
            stored.nukoMixedOriginWake === true || now.some((source) => source.ownerSeesFinalOnly),
        }),
        ...(stored.nukoOwnerJoinedItemId === undefined
          ? {}
          : { nukoOwnerJoinedItemId: stored.nukoOwnerJoinedItemId }),
      };
    });

    const turnOf = Effect.fnUntraced(function* (threadId: ThreadId, last: OrchestrationV2Run) {
      const chain = [last];
      for (let run = last; ;) {
        const earlierId = nukoContinues(run);
        const earlier = earlierId === undefined ? undefined : yield* readRun(threadId, earlierId);
        if (earlier === undefined || chain.some(({ id }) => id === earlier.id)) break;
        chain.push(earlier);
        run = earlier;
      }
      return new Set(nukoTurnRunIds(chain, last));
    });

    const joinedBy = Effect.fnUntraced(function* (
      threadId: ThreadId,
      item: OrchestrationV2TurnItem,
    ) {
      if (item.runId === null) return undefined;
      const run = yield* readRun(threadId, item.runId);
      if (run === undefined) return undefined;
      let brought: Held = {
        visibility: "owner",
        ownerWaits: false,
        byCardOnly: false,
        askingRuns: [],
        mixedWork: false,
      };
      if (item.type !== "user_input_request") {
        const isItems = (message: OrchestrationV2ConversationMessage) =>
          (item.type === "user_message" && message.id === item.messageId) ||
          IdAllocator.derive.userTurnItem({ messageId: message.id }) === item.id;
        const message =
          [...messages.values()].find(isItems) ??
          (yield* projections.getThreadRecords(threadId, ["messages"], {
            messageRunIds: [run.id],
            messageRoles: ["user"],
          })).messages.find(isItems);
        const beganTheTurn =
          item.type !== "user_message" ||
          item.inputIntent === "turn_start" ||
          item.inputIntent === "queued_turn";
        if (message === undefined || (message.id === run.userMessageId && beganTheTurn))
          return undefined;
        if (message.id.startsWith(NUKO_CARD_ANSWERED_PREFIX)) return undefined;
        if (nukoAnswersThisTurn(threadId, message, yield* turnOf(threadId, run))) return undefined;
        const waited = yield* waitedIn(threadId, message);
        brought = yield* broughtBy(threadId, message, waited, run.nukoAskingRuns);
        if (waited !== undefined && brought.visibility === "owner")
          brought = {
            ...brought,
            visibility: "owner_final_only",
            mixedWork: brought.mixedWork || waited.nukoMixedOriginWake === true,
          };
      }
      const askingRuns = nukoUniqueAskingRuns([
        ...(run.nukoAskingRuns ?? []),
        ...brought.askingRuns,
      ]);
      const mixedWork =
        run.nukoMixedWork === true ||
        brought.mixedWork ||
        !sameAskers([{ askingRuns: run.nukoAskingRuns ?? [] }, brought]);
      const before =
        run.nukoVisibility ?? (yield* storedOn(threadId, run.id))[0]?.visibility ?? "private";
      const joins =
        brought.visibility !== "private" &&
        before !== "owner" &&
        run.nukoOwnerJoinedItemId === undefined;
      const byCardOnly = showByCardOnly([
        {
          visibility: before,
          ownerWaits: run.nukoOwnerWaits === true,
          byCardOnly: run.nukoShowsByCardOnly === true,
        },
        brought,
      ]);
      const ownerWaits =
        !joins && before === "private" && (run.nukoOwnerWaits === true || brought.ownerWaits);
      if (
        !joins &&
        ownerWaits === (run.nukoOwnerWaits === true) &&
        byCardOnly === (run.nukoShowsByCardOnly === true) &&
        askingRuns.length === (run.nukoAskingRuns?.length ?? 0) &&
        mixedWork === (run.nukoMixedWork === true)
      )
        return undefined;
      return {
        ...withVisibility(run, {
          visibility: joins && before === "private" ? brought.visibility : before,
          ownerWaits,
          byCardOnly,
          askingRuns,
          mixedWork,
        }),
        ...(joins
          ? { nukoOwnerJoinedItemId: item.id }
          : run.nukoOwnerJoinedItemId === undefined
            ? {}
            : { nukoOwnerJoinedItemId: run.nukoOwnerJoinedItemId }),
      };
    });

    const withMissedJoin = Effect.fnUntraced(
      function* (run: OrchestrationV2Run) {
        const [worthALook] = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${run.threadId} AND run_id = ${run.id}
            AND type IN ('user_message', 'notification', 'user_input_request')
            AND (type = 'user_input_request'
              OR (type = 'user_message' AND COALESCE(json_extract(payload_json, '$.createdBy'), 'user') = 'user')
              OR ${sql.in("turn_item_id", [...undecidedInputs])})
          LIMIT 1
        `;
        if (worthALook === undefined) return run;
        const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
          turnItemRunId: run.id,
          turnItemTypes: ["user_message", "notification", "user_input_request"],
        });
        for (const item of turnItems
          .filter(isInput)
          .filter((item) => undecidedInputs.delete(item.id) || nukoIsFromOwner(item))
          .toSorted((left, right) => left.ordinal - right.ordinal)) {
          const joined = yield* joinedBy(run.threadId, item);
          if (joined?.nukoOwnerJoinedItemId !== undefined) return joined;
        }
        return run;
      },
      (effect, run) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Could not look again for who joined a Bot's turn.", { cause }).pipe(
              Effect.as(run),
            ),
          ),
        ),
    );

    const out: Array<OrchestrationV2DomainEvent> = [];
    for (const event of events) {
      if (isRunEvent(event) && (yield* isBot(event.threadId))) {
        const before = yield* readRun(event.threadId, event.payload.id);
        let payload = yield* stamped(event, before);
        runs.set(payload.id, payload);
        const ends = before !== undefined && !ENDED.has(before.status) && ENDED.has(payload.status);
        if (
          ends &&
          payload.nukoVisibility !== "owner" &&
          payload.nukoOwnerJoinedItemId === undefined
        )
          payload = yield* withMissedJoin(payload);
        runs.set(payload.id, payload);
        out.push({ ...event, payload });
        continue;
      }
      out.push(event);
      if (!isInputEvent(event) || !(yield* isBot(event.threadId))) continue;
      const run = yield* joinedBy(event.threadId, event.payload);
      if (run === undefined) continue;
      runs.set(run.id, run);
      out.push({
        id: EventId.make(`${event.id}:nuko-visibility`),
        type: "run.updated",
        threadId: event.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: event.occurredAt,
        payload: run,
      });
    }
    return out;
  });
  return (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
    stamp(events).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not decide whether a Bot's turn shows to the owner.", {
          cause,
        }).pipe(
          Effect.map(() => {
            if (undecidedInputs.size >= 1_000) undecidedInputs.clear();
            for (const event of events)
              if (isInputEvent(event)) undecidedInputs.add(event.payload.id);
            return events;
          }),
        ),
      ),
    );
};
