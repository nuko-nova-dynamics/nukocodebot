import { EventId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerRunFor } from "../../botTurnNote.ts";
import { formatOwnerClock, formatOwnerTime } from "../../dayReview/time.ts";
import { renderOwnerText } from "../../owner.ts";
import { nukoIsOwnerMessage } from "../../ownerMessage.ts";
import {
  addMemoryControlRule,
  INCOGNITO_SESSION_MS,
  keepOffTheRecord,
  OFF_THE_RECORD,
} from "../controlRules.ts";
import { aTurnCompleted } from "./decided.ts";
import { firstWords, namedMessages } from "./namedMessages.ts";
import { mayDecideOffTheRecord, noteOffTheRecordOffered } from "./offered.ts";
import { takeOutOfMemory } from "./takeOut.ts";
import { type OffTheRecordResult, OffTheRecordToolkit } from "./tool.ts";
import { runsOfTheTurn } from "./turnRuns.ts";

type Message = OrchestrationV2ConversationMessage;

const MESSAGES_LOOKED_THROUGH = 300;
const SAVING_TOOLS =
  /(?:t3_bot_(?:remember|share|note_write|preferences_append|instructions|knowledge))$/u;

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const isFailure = Schema.is(OrchestratorMcpFailure);

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message: renderOwnerText(message) });

const failed = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Nothing was kept out: Nuko could not read or write this chat. Call it again.",
  });

const sentAt = ({ createdAt }: Message) => DateTime.toEpochMillis(createdAt);

const ownerMessagesNewestFirst = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly payload_json: string; readonly may_be_learned: number }>`
    SELECT payload_json, ${sql.literal(aTurnCompleted("m"))} AS may_be_learned
    FROM orchestration_v2_projection_messages m
    WHERE thread_id = ${threadId} AND role = 'user'
      AND json_extract(payload_json, '$.createdBy') = 'user'
    ORDER BY created_at DESC, message_id DESC LIMIT ${MESSAGES_LOOKED_THROUGH}
  `.pipe(
    Effect.map((rows) =>
      rows.flatMap(({ payload_json, may_be_learned }) =>
        Option.toArray(decodeMessage(payload_json))
          .filter(nukoIsOwnerMessage)
          .map((message) => ({ message, mayBeLearned: may_be_learned === 1 })),
      ),
    ),
  );

const startHour = Effect.fn("Nuko.startHourOffTheRecord")(function* (
  threadId: ThreadId,
  fromMs: number,
  sql: SqlClient.SqlClient,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  const anHourAfterIt = fromMs + INCOGNITO_SESSION_MS;
  const endsMs = anHourAfterIt > nowMs ? anHourAfterIt : nowMs + INCOGNITO_SESSION_MS;
  yield* addMemoryControlRule(
    {
      botThreadId: threadId,
      mode: "incognito",
      createdBy: "owner",
      reason: OFF_THE_RECORD,
      createdAtMs: fromMs,
      expiresAtMs: endsMs,
    },
    sql,
  );
  return endsMs;
});

const writeLine = Effect.fn("Nuko.writeOffTheRecordLine")(
  function* (
    threadId: ThreadId,
    run: Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "providerThreadId">,
    named: Message,
    text: string,
  ) {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const id = TurnItemId.make(`turn-item:nuko-kept-off-the-record:${named.id}`);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:${id}:${DateTime.toEpochMillis(now)}`),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id,
            threadId,
            runId: run.id,
            nodeId: null,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: OFF_THE_RECORD,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            level: "warning",
            message: text,
            nukoBotTool: true,
          },
        },
      ],
    });
  },
  Effect.ignoreCause({ log: true }),
);

const atTime = (ms: number) => formatOwnerTime(DateTime.formatIso(DateTime.makeUnsafe(ms)));

const quoted = (messages: ReadonlyArray<Message>) =>
  messages.map(({ text }) => `"${firstWords(text)}"`).join(" and ");

export const nukoDecideOffTheRecord = Effect.fn("Nuko.decideOffTheRecord")(function* (
  threadId: ThreadId,
  quotes: ReadonlyArray<string>,
  covers: "hour" | "message",
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const callerRun = yield* nukoCallerRunFor(threads, threadId);
  const read = yield* ownerMessagesNewestFirst(sql, threadId);
  const newestFirst = read.map(({ message }) => message);
  const mayBeLearned = new Set(read.flatMap((one) => (one.mayBeLearned ? [one.message.id] : [])));
  const turnRunIds = new Set(
    callerRun === null
      ? []
      : (yield* sql<{ readonly run_id: string }>`
          SELECT run_id FROM ${runsOfTheTurn(sql, sql`${callerRun.id}`)}
        `).map(({ run_id }) => run_id),
  );
  const inThisTurn = ({ runId }: Message) => runId !== null && turnRunIds.has(runId);
  const ofThisTurn = newestFirst.filter(inThisTurn);
  if (callerRun !== null && ofThisTurn.length === 0)
    return yield* refuse("Only in a turn {{owner}} wrote in: {{they}} did not ask for this.");

  const answers = quotes.map((quote) => ({
    quote,
    ...namedMessages(quote, newestFirst, inThisTurn),
  }));
  const found = [...new Set(answers.flatMap((answer) => answer.found ?? []))];
  const named = found.length > 0 ? found : ofThisTurn;
  const notFound = answers.flatMap((answer) =>
    answer.found === null
      ? [
          {
            asked: answer.quote,
            didYouMean: answer.closest.map(({ text }) => firstWords(text, 12)),
          },
        ]
      : [],
  );
  const first = named.toSorted((left, right) => sentAt(left) - sentAt(right))[0];
  if (first === undefined) return { keptOut: [], notFound } satisfies OffTheRecordResult;

  const keptOut =
    covers === "hour" ? newestFirst.filter((message) => sentAt(message) >= sentAt(first)) : named;
  yield* Effect.forEach(
    keptOut,
    (message) => keepOffTheRecord({ threadId, id: message.id, sentAtMs: sentAt(message) }, sql),
    { discard: true },
  );
  const endsMs = covers === "hour" ? yield* startHour(threadId, sentAt(first), sql) : undefined;
  const until = endsMs === undefined ? undefined : formatOwnerClock(endsMs);

  const { runs, turnItems } = yield* threads.getThreadRecords(threadId, ["runs", "turnItems"], {
    runIds: callerRun === null ? [] : [callerRun.id],
    turnItemRunIds: callerRun === null ? [] : [callerRun.id],
    turnItemTypes: ["dynamic_tool"],
  });
  const run = runs.find(({ id }) => id === callerRun?.id);
  if (run !== undefined)
    yield* writeLine(
      threadId,
      run,
      first,
      endsMs === undefined
        ? `${quoted(named)} and its answer stay out of memory.`
        : first.runId === run.id
          ? `Off the record until ${until}. No new memories from here.`
          : `Everything since your message from ${atTime(sentAt(first))} stays out of memory, until ${atTime(endsMs)}.`,
    );

  const stillKnown = yield* takeOutOfMemory(
    sql,
    threadId,
    keptOut.filter(({ id }) => mayBeLearned.has(id)),
  );
  const savedThisTurn = turnItems.flatMap((item) =>
    item.type === "dynamic_tool" &&
    item.status === "completed" &&
    SAVING_TOOLS.test(item.toolName ?? "")
      ? [firstWords(`${item.toolName}: ${JSON.stringify(item.input ?? "")}`, 24)]
      : [],
  );
  const next = [
    ...(notFound.length > 0
      ? ["Call it again for each message not found, with more of its own words."]
      : []),
    ...(savedThisTurn.length > 0 ? ["Take back what you saved from the private part."] : []),
    ...(stillKnown.length > 0 ? ["Tell {{owner}} what could not be taken out."] : []),
  ];
  return {
    keptOut: keptOut.map(({ text }) => firstWords(text)),
    ...(until === undefined ? {} : { until }),
    ...(notFound.length === 0 ? {} : { notFound }),
    ...(savedThisTurn.length === 0 ? {} : { savedThisTurn }),
    ...(stillKnown.length === 0 ? {} : { stillKnown }),
    ...(next.length === 0 ? {} : { next: renderOwnerText(next.join(" ")) }),
  } satisfies OffTheRecordResult;
});

export const offTheRecordHandlers = McpToolAccess.toLayer(OffTheRecordToolkit, {
  t3_bot_off_the_record: McpToolAccess.actsAsCaller(({ messages, covers }) =>
    Effect.gen(function* () {
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      if (thread === undefined || !mayDecideOffTheRecord(thread))
        return yield* refuse("Only a Bot, or its worker in a thread {{owner}} wrote in, has this.");
      noteOffTheRecordOffered(thread.threadId);
      return yield* nukoDecideOffTheRecord(thread.threadId, messages, covers).pipe(
        Effect.mapError((error) => (isFailure(error) ? error : failed())),
      );
    }),
  ),
});
