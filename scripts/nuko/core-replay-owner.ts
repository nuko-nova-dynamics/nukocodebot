import type * as NodeSqlite from "node:sqlite";

import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RUN_STOPPED_BY_USER_REASON } from "@t3tools/contracts/orchestrationV2";
import {
  latestRootProviderFailure,
  orchestrationV2WorktreePending,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  type OwnerAction,
  type OwnerEvent,
  type OwnerState,
  type OwnerStep,
  stepOwner,
} from "../../apps/server/src/nuko/core/owner.ts";
import {
  ownerFacts,
  type OwnerKnown,
  type OwnerRows,
} from "../../apps/server/src/nuko/core/ownerFacts.ts";
import { nukoIsQuestionAnswerMessage } from "../../apps/server/src/nuko/botChat/answerMessage.ts";
import { nukoHeldElsewhere } from "../../apps/server/src/nuko/heldReports.ts";
import { isPrivateText } from "../../apps/server/src/nuko/memory/privateText.ts";
import { nukoTurnGroups } from "../../apps/server/src/nuko/messagesTogether.ts";
import { nukoFollowsModel } from "../../apps/server/src/nuko/modelPick.ts";
import { nukoIsOwnerMessage } from "../../apps/server/src/nuko/ownerMessage.ts";
import { NUKO_FORCE_STOP_REASON } from "../../apps/server/src/nuko/ownerRunsNext.ts";
import { isActiveRun } from "../../apps/server/src/orchestration-v2/CommandPolicy.ts";
import { derive } from "../../packages/provider-core/src/server/IdAllocator.ts";
import { isLaunchCompletion } from "../../apps/server/src/orchestration-v2/NotificationMailbox.ts";
import type { Fact, Tally } from "./core-replay-tally.ts";

type Fields = Record<string, unknown>;

export type OwnerCore = (input: {
  readonly state: OwnerState;
  readonly event: OwnerEvent;
}) => OwnerStep | string;

export const ownerCore: OwnerCore = (input) => {
  const answer = Effect.runSync(Effect.result(stepOwner(input)));
  if (Result.isSuccess(answer)) return answer.success;
  if (answer.failure.code === "load") throw new Error(answer.failure.message);
  return `the core failed: ${answer.failure.code}`;
};

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
const RUN = [
  "id",
  "ordinal",
  "status",
  "userMessageId",
  "rootNodeId",
  "activeAttemptId",
  "providerThreadId",
  "providerInstanceId",
  "modelSelection",
  "queuePosition",
  "queueHeld",
  "nukoHeldBy",
  "nukoInLine",
  "nukoGoesAlone",
  "nukoOwnTurnFrom",
  "checkpointId",
  "restartBackgroundWorkOnly",
  "nukoWaitsFor",
  "nukoTries",
  "steerWhenReadyRunId",
  "explicitQueue",
  "freshContext",
  "nukoAutoBotReply",
  "nukoAskingRuns",
  "nukoVisibility",
  "restartContinuationOfRunId",
  "usageLimitContinuationOfRunId",
  "manualContinuationOfRunId",
  "backgroundContinuationOfRunId",
  "nukoHolder.providerThreadId",
  "nukoHolder.modelSelection",
  "nukoWorkspaceHeld",
  "requestedAt",
  "startedAt",
  "completedAt",
  "workspacePreparation.type",
] as const;
const MESSAGE = [
  "id",
  "runId",
  "role",
  "createdBy",
  "creationSource",
  "scheduledTaskId",
  "senderThreadId",
  "linkedSender.environmentId",
  "linkedSender.threadId",
  "nukoBotGroup.groupId",
  "nukoBotGroup.conversationId",
  "nukoAskingRuns",
  "notification.source.kind",
  "notification.source.launchedThreadId",
  "notification.source.pullRequest.headSha",
  "delegatedCompletion.generation",
  "followsThreadSelection",
  "nukoPickedAt",
  "askingProviderThreadId",
  "idleCompaction",
  "nukoReminderOwnerBotId",
  "createdAt",
] as const;
const TURN = ["id", "runAttemptId", "ordinal", "status", "startedAt", "completedAt"] as const;
const REQUEST = [
  "id",
  "providerTurnId",
  "kind",
  "status",
  "responseCapability.type",
  "createdAt",
  "resolvedAt",
] as const;
const SESSION = ["id", "driver", "capabilities.turns"] as const;
const PROVIDER_THREAD = ["id", "providerSessionId"] as const;
const THREAD = [
  "id",
  "modelSelection",
  "nukoModelPickedAt",
  "lineage.parentThreadId",
  "worktreePath",
  "handoff.state",
  "archivedAt",
  "deletedAt",
  "botConfig.standbyOf",
] as const;
const ITEM = [
  "id",
  "type",
  "status",
  "runId",
  "nodeId",
  "messageId",
  "startedAt",
  "completedAt",
  "updatedAt",
  "ordinal",
  "stoppedBy.threadId",
  "failure.class",
  "failure.resetAt",
  "source.kind",
] as const;
const TIMES = new Set([
  "requestedAt",
  "startedAt",
  "completedAt",
  "createdAt",
  "updatedAt",
  "resolvedAt",
  "nukoPickedAt",
  "nukoModelPickedAt",
  "archivedAt",
  "deletedAt",
]);
const NULLABLE = new Set([
  "runId",
  "nodeId",
  "rootNodeId",
  "activeAttemptId",
  "providerThreadId",
  "providerSessionId",
  "runAttemptId",
  "providerTurnId",
  "startedAt",
  "completedAt",
  "resolvedAt",
  "archivedAt",
  "deletedAt",
  "worktreePath",
]);

const picked = (paths: ReadonlyArray<string>) =>
  `json_extract(payload_json, ${paths.map((path) => quote(`$.${path}`)).join(", ")})`;
const SPACE = "char(9, 10, 11, 12, 13, 32)";
const START = `ltrim(json_extract(payload_json, '$.text'), ${SPACE})`;
const turnWithoutWords = (path: string) =>
  `json_remove(json_extract(payload_json, '$.${path}'), '$.bot', '$.unattested', '$.ownerMessage')`;
const MESSAGE_FACTS_WITHOUT_TEXT = `json_array(
  coalesce(json_array_length(payload_json, '$.attachments'), 0),
  CASE WHEN substr(${START}, 1, 1) = '/' THEN rtrim(substr(${START}, 1, 60), ${SPACE}) ELSE '' END,
  json_type(payload_json, '$.nukoPickedAt'),
  json_type(payload_json, '$.context.guest') IS NOT NULL,
  ${turnWithoutWords("nukoBotTurn")},
  ${turnWithoutWords("linkedSender.nukoBotTurn")},
  json_type(payload_json, '$.linkedSender.nukoBot') IS NOT NULL,
  coalesce(length(json_extract(payload_json, '$.text')), 0),
  CASE WHEN json_extract(payload_json, '$.creationSource') = 'mcp'
    THEN nuko_is_private(json_extract(payload_json, '$.text')) ELSE 0 END
)`;
const STOPPED_FOR_A_MESSAGE = ["Stopped to send a new message", "Stopped to apply /goal"];
const STOP_REASONS = [...STOPPED_FOR_A_MESSAGE, RUN_STOPPED_BY_USER_REASON, NUKO_FORCE_STOP_REASON];

const parsed = (paths: ReadonlyArray<string>, json: string): Fields => {
  const values = JSON.parse(json) as ReadonlyArray<unknown>;
  const row: Fields = {};
  for (const [index, path] of paths.entries()) {
    const names = path.split(".");
    const last = names.at(-1)!;
    let value = values[index];
    if (value === null && !(names.length === 1 && NULLABLE.has(path))) continue;
    if (typeof value === "string" && TIMES.has(path)) value = DateTime.makeUnsafe(value);
    let target = row;
    for (const name of names.slice(0, -1)) target = (target[name] ??= {}) as Fields;
    target[last] = value;
  }
  return row;
};
const messageOf = (fields: string, extra: string): Fields => {
  const [attachments, text, pickedType, guest, turn, linkedTurn, linkedBot, characters, isPrivate] =
    JSON.parse(extra) as [
      number,
      string,
      string | null,
      number,
      Fields | string | null,
      Fields | string | null,
      number,
      number,
      number,
    ];
  const objectOf = (json: Fields | string | null) =>
    typeof json === "string" ? (JSON.parse(json) as Fields) : json;
  const row = parsed(MESSAGE, fields);
  if (pickedType === "null") row.nukoPickedAt = null;
  const source = (row.notification as { source: Fields } | undefined)?.source;
  if (source?.kind === "background_command") source.kind = "command";
  if (guest === 1) row.context = { guest: {} };
  if (turn !== null) row.nukoBotTurn = objectOf(turn);
  if (linkedTurn !== null) (row.linkedSender as Fields).nukoBotTurn = objectOf(linkedTurn);
  if (linkedBot === 1) (row.linkedSender as Fields).nukoBot = {};
  return {
    ...row,
    characters,
    isPrivate: isPrivate === 1,
    text,
    attachments: Array.from({ length: attachments }, () => ({})),
  };
};
const threadOf = (fields: string, isBot: number): Fields => {
  const row = parsed(THREAD, fields);
  const { botConfig, ...rest } = row;
  return {
    archivedAt: null,
    deletedAt: null,
    ...rest,
    lineage: { parentThreadId: null, ...(rest.lineage as Fields | undefined) },
    ...(isBot === 1 ? { botConfig: botConfig ?? {} } : {}),
  };
};

const timeOf = (value: unknown) =>
  value == null ? undefined : DateTime.toEpochMillis(value as DateTime.Utc);

interface LogEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly at: number;
  readonly command: string | null;
  readonly kind:
    | "run"
    | "message"
    | "turn"
    | "request"
    | "session"
    | "provider"
    | "thread"
    | "command";
  readonly created: boolean;
  readonly row: Fields;
}
type Group = ReadonlyArray<LogEvent>;
const OPENING = new Set<unknown>(["preparing", "starting", "running"]);
const openedIn = (group: Group, known: State) =>
  new Set(
    group.flatMap(({ kind, row }) =>
      kind === "run" &&
      known.runs.get(row.id as string)?.status === "queued" &&
      OPENING.has(row.status)
        ? [row.id]
        : [],
    ),
  );

const KINDS = {
  run: RUN,
  message: MESSAGE,
  turn: TURN,
  request: REQUEST,
  session: SESSION,
  provider: PROVIDER_THREAD,
} as const;
const KIND_OF: Record<string, keyof typeof KINDS | "thread"> = {
  "run.created": "run",
  "run.updated": "run",
  "message.updated": "message",
  "provider-turn.updated": "turn",
  "runtime-request.updated": "request",
  "provider-session.attached": "session",
  "provider-session.updated": "session",
  "provider-thread.updated": "provider",
  "thread.model-selection-updated": "thread",
  "thread.provider-switched": "thread",
  "thread.archived": "thread",
  "thread.unarchived": "thread",
  "thread.deleted": "thread",
};
const typesOf = (kind: LogEvent["kind"]) =>
  Object.keys(KIND_OF)
    .filter((type) => KIND_OF[type] === kind)
    .map(quote)
    .join(", ");
const READ_LOG = `
  SELECT sequence, event_id AS eventId, event_type AS type, occurred_at AS at, command_id AS command,
    CASE
      ${Object.entries(KINDS)
        .map(
          ([kind, paths]) =>
            `WHEN event_type IN (${typesOf(kind as LogEvent["kind"])}) THEN ${picked(paths)}`,
        )
        .join("\n      ")}
      ELSE ${picked(THREAD)}
    END AS fields,
    CASE WHEN event_type = 'message.updated' THEN ${MESSAGE_FACTS_WITHOUT_TEXT} END AS extra,
    json_type(payload_json, '$.botConfig') = 'object' AS isBot
  FROM orchestration_events
  WHERE stream_id = ? AND aggregate_kind = 'thread' AND application_event_version = 2
    AND sequence > ? AND sequence <= ?
    AND event_type IN (${Object.keys(KIND_OF).map(quote).join(", ")})
    AND (event_type <> 'message.updated' OR command_id IS NOT NULL
      OR json_extract(payload_json, '$.role') = 'user')
  ORDER BY sequence LIMIT 2000`;

const STOPS = new Set(["run.interrupt", "thread.stop"]);
const QUEUE_COMMANDS = new Set([
  "queue.resume",
  "queued-run.start",
  "queued-run.reorder",
  "queued-run.cancel",
  "queued-run.edit",
  "queued-message.promote-to-steer",
]);

interface Input {
  readonly ordinal: number;
  readonly run: unknown;
  readonly status: unknown;
  readonly read: number | undefined;
  readonly isDelegatedResult: boolean;
}
interface Items {
  readonly inputs: ReadonlyMap<string, Input>;
  readonly stops: ReadonlyArray<Fields>;
  readonly errors: ReadonlyArray<Fields>;
}

const CAPTURE = "effect:checkpoint.capture:";
const isSaving = (run: Fields | undefined) => run?.endedAt !== undefined;

interface Capture {
  readonly status: string;
  readonly to: string | null;
}

const whileFilesAreSaved = (
  events: ReadonlyArray<LogEvent>,
  captures: ReadonlyMap<string, Capture>,
): ReadonlyArray<LogEvent> => {
  const out = [...events];
  const gaveUp: Array<{ readonly place: number; readonly event: LogEvent }> = [];
  const updates = Map.groupBy(
    events.flatMap((event, place) => (event.kind === "run" ? [{ event, place }] : [])),
    ({ event }) => event.row.id as string,
  );
  for (const [id, all] of updates) {
    const from = all.findIndex(({ event }) => event.row.status === "completed");
    const end = all[from]?.event;
    if (end === undefined || end.row.checkpointId != null) continue;
    const after = all.slice(from);
    const saved = after.findIndex(
      ({ event: { row } }) => row.status !== "completed" || row.checkpointId != null,
    );
    const capture = captures.get(id);
    const isUnsettled = capture?.status === "pending" || capture?.status === "running";
    const gaveUpAt = saved < 0 && capture?.status === "failed" ? Date.parse(capture.to ?? "") : NaN;
    if (saved < 0 && !isUnsettled && Number.isNaN(gaveUpAt)) continue;
    const waiting = after.filter(({ event }, index) =>
      saved >= 0 ? index < saved : Number.isNaN(gaveUpAt) || event.at <= gaveUpAt,
    );
    for (const { event, place } of waiting)
      out[place] = {
        ...event,
        row: { ...event.row, status: "waiting", completedAt: null, endedAt: end.row.completedAt },
      };
    const isOver = after[saved];
    if (isOver !== undefined) out[isOver.place] = { ...isOver.event, eventId: end.eventId };
    if (Number.isNaN(gaveUpAt)) continue;
    const last = waiting.at(-1)!;
    const next = events.findIndex((event, place) => place > last.place && event.at > gaveUpAt);
    const place = next < 0 ? events.length : next;
    gaveUp.push({
      place,
      event: {
        ...last.event,
        sequence: events[place - 1]!.sequence,
        eventId: end.eventId,
        at: gaveUpAt,
        command: null,
      },
    });
  }
  for (const { place, event } of gaveUp.toSorted((left, right) => right.place - left.place))
    out.splice(place, 0, event);
  return out;
};

interface ThreadLog {
  readonly sql: SqlClient.SqlClient;
  readonly groups: ReadonlyArray<Group>;
  readonly baseline: State;
  readonly knownFrom: number;
  readonly items: Items;
  readonly resumes: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  readonly commands: ReadonlyMap<string, string>;
  readonly rows: State;
}

interface State {
  thread: Fields;
  readonly runs: Map<string, Fields>;
  readonly messages: Map<string, Fields>;
  readonly turns: Map<string, Fields>;
  readonly requests: Map<string, Fields>;
  readonly sessions: Map<string, Fields>;
  readonly providers: Map<string, Fields>;
  readonly pressed: Set<unknown>;
  readonly along: Set<string>;
}

const mapOf = (state: State, kind: Exclude<LogEvent["kind"], "thread" | "command">) =>
  ({
    run: state.runs,
    message: state.messages,
    turn: state.turns,
    request: state.requests,
    session: state.sessions,
    provider: state.providers,
  })[kind];
const copyOf = (state: State): State => ({
  thread: state.thread,
  runs: new Map(state.runs),
  messages: new Map(state.messages),
  turns: new Map(state.turns),
  requests: new Map(state.requests),
  sessions: new Map(state.sessions),
  providers: new Map(state.providers),
  pressed: new Set(state.pressed),
  along: new Set(state.along),
});
const apply = (state: State, event: LogEvent) => {
  if (event.kind === "command") return;
  if (event.kind === "thread") {
    state.thread = event.row;
    return;
  }
  const rows = mapOf(state, event.kind);
  const id = event.row.id as string;
  const before = rows.get(id);
  rows.set(
    id,
    event.kind === "run" && before?.explicitQueue === true
      ? { explicitQueue: true, ...event.row }
      : event.row,
  );
};

const inputOf = (items: Items, message: Fields) =>
  items.inputs.get(derive.userTurnItem({ messageId: message.id as never }));

const CONTINUES = [
  "restartContinuationOfRunId",
  "usageLimitContinuationOfRunId",
  "manualContinuationOfRunId",
  "backgroundContinuationOfRunId",
];
const askedIn = (row: Fields | undefined) =>
  ((row?.nukoAskingRuns ?? []) as ReadonlyArray<{ readonly originRunId: string }>).map(
    ({ originRunId }) => originRunId,
  );
const earlierTurns = (state: State, arriving: Fields | undefined) => {
  const found = new Set<unknown>();
  const next: Array<unknown> = askedIn(arriving);
  for (const run of state.runs.values())
    if (!isDone(run))
      next.push(
        run.id,
        ...askedIn(run),
        ...askedIn(state.messages.get(run.userMessageId as string)),
      );
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    const run = state.runs.get(id as string);
    if (run === undefined || found.has(id)) continue;
    found.add(id);
    next.push(...CONTINUES.flatMap((name) => run[name] ?? []));
  }
  return found;
};

const RECENT_RUNS = 30;
const isDone = (run: Fields) =>
  !["queued", "preparing", "starting", "running", "waiting"].includes(run.status as string);

const withItsWaitReason = (run: Fields): Fields =>
  run.steerWhenReadyRunId !== undefined && run.nukoWaitsFor === undefined
    ? { ...run, nukoWaitsFor: "starting" }
    : run;

const ownerRows = (
  state: State,
  items: Items,
  at: number,
  arriving?: Fields,
  ended?: Fields,
): OwnerRows => {
  const all = [...state.runs.values()].toSorted(
    (left, right) => (left.ordinal as number) - (right.ordinal as number),
  );
  const earlier = earlierTurns(state, arriving);
  const runs = all.filter(
    (run, index) =>
      index >= all.length - RECENT_RUNS ||
      !isDone(run) ||
      earlier.has(run.id) ||
      run.id === ended?.id,
  );
  const runIds = new Set(runs.map((run) => run.id));
  const openers = new Set(runs.map((run) => run.userMessageId));
  const attempts = new Set(runs.map((run) => run.activeAttemptId));
  const messages = [...state.messages.values()].filter(
    (message) => runIds.has(message.runId) || openers.has(message.id),
  );
  const joined = messages.flatMap((message) => {
    const item = inputOf(items, message);
    const opensItsTurn = state.runs.get(message.runId as string)?.userMessageId === message.id;
    if (message.runId === null || opensItsTurn || item?.isDelegatedResult === true) return [];
    const unread = item?.read === undefined || item.read > at || item.run !== message.runId;
    return unread
      ? [
          {
            id: derive.userTurnItem({ messageId: message.id as never }),
            type: "user_message",
            ...(state.along.has(`${message.id as string} ${message.runId as string}`)
              ? { inputIntent: "promoted_queued_to_steer", providerTurnId: null }
              : { inputIntent: "steer" }),
            status: "pending",
            ordinal: item?.ordinal ?? 0,
            runId: message.runId,
            messageId: message.id,
          },
        ]
      : [];
  });
  const unreadIds = new Set(joined.map(({ messageId }) => messageId));
  const placesInTheChat = messages.flatMap((message) => {
    const item = inputOf(items, message);
    return item === undefined || unreadIds.has(message.id)
      ? []
      : [
          {
            id: derive.userTurnItem({ messageId: message.id as never }),
            type: "user_message",
            inputIntent: "turn_start",
            status: "completed",
            ordinal: item.ordinal,
            runId: message.runId,
            messageId: message.id,
          },
        ];
  });
  const past = (item: Fields) => (timeOf(item.startedAt) ?? timeOf(item.updatedAt) ?? 0) < at;
  return {
    thread: state.thread,
    runs: runs.map(withItsWaitReason),
    messages,
    providerTurns: [...state.turns.values()].filter((turn) => attempts.has(turn.runAttemptId)),
    providerThreads: [...state.providers.values()],
    providerSessions: [...state.sessions.values()],
    runtimeRequests: [...state.requests.values()],
    turnItems: [
      ...joined,
      ...placesInTheChat,
      ...items.stops.filter((item) => past(item) || state.pressed.has(item.id)),
      ...items.errors.filter((item) => (timeOf(item.updatedAt) ?? 0) <= at),
    ],
  } as unknown as OwnerRows;
};

const sqlOf = (db: NodeSqlite.DatabaseSync) =>
  ((parts: TemplateStringsArray, ...values: ReadonlyArray<string>) =>
    Effect.sync(() =>
      db.prepare(parts.join("?")).all(...values),
    )) as unknown as SqlClient.SqlClient;

export const readThread = (
  db: NodeSqlite.DatabaseSync,
  thread: string,
  prunedThrough: number,
  head: number,
  windowStart: number,
): ThreadLog => {
  const all = <Row>(sql: string, ...values: ReadonlyArray<string | number>) =>
    db.prepare(sql).all(...values) as unknown as ReadonlyArray<Row>;
  db.function("nuko_is_private", (text) => (isPrivateText(String(text)) ? 1 : 0));
  db.exec("BEGIN");
  try {
    const events: Array<LogEvent> = [];
    for (let after = prunedThrough; ;) {
      const page = all<{
        sequence: number;
        eventId: string;
        type: string;
        at: string;
        command: string | null;
        fields: string;
        extra: string | null;
        isBot: number;
      }>(READ_LOG, thread, after, head);
      for (const { sequence, eventId, type, at, command, fields, extra, isBot } of page) {
        const kind = KIND_OF[type]!;
        const row =
          kind === "message"
            ? messageOf(fields, extra!)
            : kind === "thread"
              ? threadOf(fields, isBot)
              : parsed(KINDS[kind], fields);
        if (kind === "message" && row.role !== "user") continue;
        events.push({
          sequence,
          eventId,
          at: Date.parse(at),
          command,
          kind,
          created: type === "run.created",
          row,
        });
      }
      if (page.length < 2000) break;
      after = page.at(-1)!.sequence;
    }

    const table = (name: string) => `orchestration_v2_projection_${name}`;
    const read = (name: string, paths: ReadonlyArray<string>, where = "") =>
      new Map(
        all<{ fields: string }>(
          `SELECT ${picked(paths)} AS fields FROM ${table(name)} WHERE thread_id = ? ${where}`,
          thread,
        ).map(({ fields }) => {
          const row = parsed(paths, fields);
          return [row.id as string, row] as const;
        }),
      );
    const [threadRow] = all<{ fields: string; isBot: number }>(
      `SELECT ${picked(THREAD)} AS fields, json_type(payload_json, '$.botConfig') = 'object' AS isBot
       FROM ${table("threads")} WHERE thread_id = ?`,
      thread,
    );
    const rows: State = {
      thread: threadOf(threadRow!.fields, threadRow!.isBot),
      runs: read("runs", RUN),
      messages: new Map(
        all<{ fields: string; extra: string }>(
          `SELECT ${picked(MESSAGE)} AS fields, ${MESSAGE_FACTS_WITHOUT_TEXT} AS extra
           FROM ${table("messages")} WHERE thread_id = ? AND role = 'user'`,
          thread,
        ).map(({ fields, extra }) => {
          const row = messageOf(fields, extra);
          return [row.id as string, row] as const;
        }),
      ),
      turns: read("provider_turns", TURN),
      requests: read("runtime_requests", REQUEST),
      sessions: read("provider_sessions", SESSION),
      providers: read("provider_threads", PROVIDER_THREAD),
      pressed: new Set(),
      along: new Set(),
    };
    const items = all<{ fields: string; reason: string | null }>(
      `SELECT ${picked(ITEM)} AS fields,
        CASE WHEN type = 'run_interrupt_request' AND json_extract(payload_json, '$.message')
          IN (${STOP_REASONS.map(quote).join(", ")})
          THEN json_extract(payload_json, '$.message') END AS reason
       FROM ${table("turn_items")}
       WHERE thread_id = ? AND type IN ('user_message', 'notification', 'run_interrupt_request', 'error')`,
      thread,
    ).map(({ fields, reason }) => ({ ...parsed(ITEM, fields), message: reason ?? "" }) as Fields);
    const resumes = all<{ from: string; to: string | null }>(
      `SELECT created_at AS "from", completed_at AS "to" FROM orchestration_v2_effect_outbox
       WHERE thread_id = ? AND effect_type = 'provider-runtime.continue'`,
      thread,
    ).map(({ from, to }) => ({
      from: Date.parse(from),
      to: to === null ? Number.POSITIVE_INFINITY : Date.parse(to),
    }));

    const captures = new Map(
      all<Capture & { readonly run: string }>(
        `SELECT substr(effect_id, ${CAPTURE.length + 1}) AS run, status,
           coalesce(completed_at, updated_at) AS "to"
         FROM orchestration_v2_effect_outbox
         WHERE thread_id = ? AND effect_type = 'checkpoint.capture'`,
        thread,
      ).map(({ run, ...capture }) => [run, capture] as const),
    );

    const receipts = all<{ id: string; type: string; sequence: number; at: string }>(
      `SELECT command_id AS id, command_type AS type, result_sequence AS sequence, accepted_at AS at
         FROM orchestration_command_receipts
         WHERE aggregate_kind = 'thread' AND aggregate_id = ? AND status = 'accepted'
           AND command_type IN (${["message.dispatch", ...STOPS, ...QUEUE_COMMANDS].map(quote).join(", ")})`,
      thread,
    );
    const written = new Set(events.map(({ command }) => command));
    const inTheLine = new Set(
      events.flatMap(({ kind, command }) => (kind === "run" || kind === "message" ? command : [])),
    );
    const commands = new Map(
      receipts
        .filter(({ id, type }) => type !== "message.dispatch" || !inTheLine.has(id))
        .map(({ id, type }) => [id, type] as const),
    );
    for (const { id, sequence, at } of receipts)
      if (sequence > prunedThrough && sequence <= head && !written.has(id))
        events.push({
          sequence,
          eventId: `command ${id}`,
          at: Date.parse(at),
          command: id,
          kind: "command",
          created: false,
          row: {},
        });
    events.sort((left, right) => left.sequence - right.sequence);

    const baseline = copyOf(rows);
    let knownFrom = 0;
    const seen = new Set<string>();
    for (const event of events) {
      if (event.kind === "command") continue;
      const id = `${event.kind} ${event.row.id as string}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (event.kind === "thread") {
        baseline.thread = event.row;
        continue;
      }
      const before = mapOf(baseline, event.kind);
      const born = timeOf(event.row.createdAt ?? event.row.startedAt ?? event.row.requestedAt);
      const isOlder = !event.created && born !== undefined && born < windowStart;
      if (
        event.kind === "session" ||
        event.kind === "provider" ||
        (event.kind === "message" && isOlder)
      ) {
        before.set(event.row.id as string, event.row);
      } else {
        before.delete(event.row.id as string);
        const wasOver =
          (timeOf(event.row.completedAt ?? event.row.resolvedAt) ?? Number.POSITIVE_INFINITY) <
          windowStart;
        if (isOlder && wasOver) before.set(event.row.id as string, event.row);
        else if (isOlder || (event.kind === "run" && !event.created))
          knownFrom = Math.max(knownFrom, event.sequence);
      }
    }
    const groups: Array<Array<LogEvent>> = [];
    for (const event of whileFilesAreSaved(events, captures)) {
      const last = groups.at(-1)?.[0];
      const sharesTheStart =
        event.command === null &&
        last?.command === null &&
        last.at === event.at &&
        last.kind === "run" &&
        OPENING.has(last.row.status) &&
        (event.kind === "run" || event.kind === "message");
      if (sharesTheStart || (event.command !== null && last?.command === event.command))
        groups.at(-1)!.push(event);
      else groups.push([event]);
    }
    const inputs = new Map(
      items
        .filter((item) => item.type === "user_message" || item.type === "notification")
        .map((item) => [
          item.id as string,
          {
            ordinal: Number(item.ordinal ?? 0),
            run: item.runId,
            status: item.status,
            read: item.status === "completed" ? timeOf(item.completedAt) : undefined,
            isDelegatedResult: (item.source as Fields | undefined)?.kind === "delegated_task",
          },
        ]),
    );
    return {
      sql: sqlOf(db),
      groups,
      baseline,
      knownFrom,
      items: {
        inputs,
        stops: items.filter((item) => item.type === "run_interrupt_request"),
        errors: items.filter((item) => item.type === "error"),
      },
      resumes,
      commands,
      rows,
    };
  } finally {
    db.exec("COMMIT");
  }
};

interface Deed {
  readonly verb: string;
  readonly message?: string | undefined;
  readonly at?: number;
}
interface Decision {
  readonly name: string;
  readonly eventId: string;
  readonly state: OwnerState;
  readonly event: OwnerEvent;
  readonly messageIds: ReadonlyArray<string>;
  readonly recorded: ReadonlyArray<Deed>;
  readonly guessedWant: boolean;
  readonly withdrawn: ReadonlySet<string>;
  readonly cutAfterMs: number;
  readonly nextThing: string;
  readonly moment: Moment;
}
interface Moment {
  readonly at: number;
  readonly now: number;
  readonly rows: State;
  readonly sinceServerStart: number | undefined;
  readonly rules?: string;
  readonly later?: (message: string) => Later;
  readonly resumes?: ThreadLog["resumes"];
  readonly errors?: Items["errors"];
  readonly arriving?: { readonly message: Fields; readonly run: Fields | undefined };
}

interface Later {
  readonly did: string;
  readonly at: number | undefined;
}

const whatItIs = (message: Fields, run: Fields | undefined) => {
  const id = message.id as string;
  if (nukoIsOwnerMessage(message as never))
    return nukoIsQuestionAnswerMessage(id) ? "the owner's card answer" : "the owner's message";
  if (nukoIsQuestionAnswerMessage(id)) return "another Bot's card answer";
  const source = (message.notification as { source: Fields } | undefined)?.source;
  if (message.delegatedCompletion !== undefined || source?.kind === "delegated_task")
    return "a delegated result";
  if (isLaunchCompletion(message as never)) return "a launch result";
  if (id.startsWith("nuko-undelivered:")) return "news that an answer was not delivered";
  if (source?.kind === "command") return "a finished command";
  if (source?.pullRequest !== undefined) return "pull request news with a head";
  if (source !== undefined) return "other news";
  if (message.scheduledTaskId !== undefined) return "a routine";
  if (run?.nukoAutoBotReply === true || id.startsWith("nuko-bot-reply:")) return "a Bot's answer";
  if (message.linkedSender !== undefined) return "an agent on another machine";
  return message.creationSource === "mcp" ? "an agent" : "the server or a guest";
};
const whyItWaits = (run: Fields | undefined) =>
  run === undefined
    ? "it joined"
    : run.queueHeld === true
      ? "held"
      : run.steerWhenReadyRunId !== undefined
        ? "the turn is starting"
        : ((run.nukoWaitsFor as string | undefined) ??
          (run.explicitQueue === true ? "queued on purpose" : "not recorded"));

const messageIn = ({ moment: { rows, arriving } }: Decision, id: string) => {
  const isIt = arriving?.message.id === id;
  const message = isIt ? arriving.message : rows.messages.get(id);
  const run = isIt
    ? arriving.run
    : [...rows.runs.values()].findLast((candidate) => candidate.userMessageId === id);
  return message === undefined
    ? undefined
    : { is: whatItIs(message, run), waitsFor: whyItWaits(run), written: timeOf(message.createdAt) };
};
const lastTurn = ({ rows, errors }: Moment) => {
  const last = [...rows.runs.values()].findLast((run) => isDone(run) && run.startedAt !== null);
  const failure = errors?.findLast((item) => item.runId === last?.id)?.failure as
    | Fields
    | undefined;
  const isLimited = last?.status === "failed" && failure?.class === "usage_limit";
  return { last, isLimited, resetAt: isLimited ? failure?.resetAt : undefined };
};
const secondsBetween = (from: number | undefined, to: number) =>
  from === undefined || !Number.isFinite(to) || !Number.isFinite(from)
    ? "none"
    : Math.round((to - from) / 100) / 10;

const explain = (decision: Decision, step: OwnerStep) => {
  const { state, event, messageIds, moment, recorded, cutAfterMs } = decision;
  const { at, now, rows, sinceServerStart } = moment;
  const active = [...rows.runs.values()].findLast((run) => isActiveRun(run as never));
  const { last, isLimited, resetAt } = lastTurn(moment);
  const saving = [...rows.runs.values()].findLast(isSaving);
  const queued = [...rows.runs.values()].filter((run) => run.status === "queued");
  const opener = rows.messages.get(active?.userMessageId as string);
  return {
    "hours before the end of the log": Math.round((now - at) / 360_000) / 10,
    "seconds since the server started": secondsBetween(sinceServerStart, at),
    "seconds since the last turn ended": secondsBetween(timeOf(last?.completedAt), at),
    "how the last turn ended": last?.status ?? "none",
    "what else holds a line": {
      "seconds since a turn ended whose files are still being saved":
        saving === undefined ? "no such turn" : secondsBetween(timeOf(saving.endedAt), at),
      "the last turn hit a usage limit": !isLimited
        ? "no"
        : typeof resetAt === "string"
          ? `yes, resets in ${secondsBetween(at, Date.parse(resetAt))} seconds`
          : "yes, without a known reset",
      "a cut turn is planned to go on":
        moment.resumes?.some(({ from, to }) => from < at && at <= to) ?? "not known",
      "the thread moves, is archived or a stand-in": state.closed,
      "messages that wait for a workspace": queued.filter((run) => run.nukoWorkspaceHeld === true)
        .length,
      "reports that another session holds": queued.filter((run) => run.nukoHolder !== undefined)
        .length,
      "messages on hold": queued.filter((run) => run.queueHeld === true).length,
    },
    turn:
      active === undefined
        ? "none"
        : {
            status: active.status,
            "opened by": opener === undefined ? "unknown" : whatItIs(opener, active),
            "goes on with an earlier turn": CONTINUES.some((name) => active[name] !== undefined),
            "seconds since it was asked for": secondsBetween(timeOf(active.requestedAt), at),
            "seconds since it ran": secondsBetween(timeOf(active.startedAt), at),
          },
    messages: messageIds.map((id, index) => {
      const about = messageIn(decision, id);
      const later = moment.later?.(id);
      return {
        id: index + 1,
        is: about?.is ?? "unknown",
        "waits for": about?.waitsFor ?? "unknown",
        "seconds since it was written": secondsBetween(about?.written, at),
        ...(later === undefined
          ? {}
          : {
              "what became of it": later.did,
              "seconds until then": secondsBetween(at, later.at ?? Number.POSITIVE_INFINITY),
            }),
      };
    }),
    server: recorded.map((deed) => ({
      did: deed.verb,
      id: deed.message === undefined ? 0 : messageIds.indexOf(deed.message) + 1,
      ...(deed.message === undefined || messageIds.includes(deed.message)
        ? {}
        : {
            "a message that was not in line": messageIn(decision, deed.message)?.is ?? "a new one",
          }),
      ...(deed.at === undefined ? {} : { "after seconds": secondsBetween(at, deed.at) }),
    })),
    "seconds until something else happened": secondsBetween(0, cutAfterMs),
    "what happened then": decision.nextThing,
    state,
    event,
    actions: step.actions,
  };
};

interface Named {
  readonly verb: string;
  readonly group: number;
  readonly stuck: OwnerState["msgs"][number]["stuck"] | undefined;
  readonly from: OwnerState["msgs"][number]["from"] | undefined;
  readonly is: string | undefined;
  readonly isIt: boolean;
}

const SAME_RULE = "planned, and today's server has the same rule by now:";
const NEW_RULE = "planned, new with the core:";
const JOINS_NOW = new Set([
  "a finished command",
  "a launch result",
  "news that an answer was not delivered",
]);
const joinsLater = ({ verb, isIt }: Named) => verb === "join" && !isIt;
const isOwners = ({ from }: Pick<Named, "from">) => from === "Owner" || from === "Card";

const KNOWN: ReadonlyArray<{
  readonly judge: string;
  readonly fits: (decision: {
    readonly name: string;
    readonly expected: string;
    readonly recorded: string;
    readonly state: OwnerState;
    readonly onlyCore: ReadonlyArray<Named>;
    readonly onlyServer: ReadonlyArray<Named>;
    readonly hasNoKnownReset: boolean;
    readonly sharesAStart: boolean;
  }) => boolean;
}> = [
  {
    judge: `${SAME_RULE} waiting messages of agents share one turn (#426)`,
    fits: ({ onlyCore, onlyServer, sharesAStart }) =>
      sharesAStart &&
      onlyServer.length === 0 &&
      onlyCore.length > 0 &&
      onlyCore.every(({ verb, group }) => verb === "start" && group > 0),
  },
  {
    judge: `${SAME_RULE} nobody else joins a turn of the owner's that holds a card answer (#335, #404)`,
    fits: ({ state, onlyCore, onlyServer }) =>
      (state.approval ||
        (state.mine && onlyCore.some(({ verb, from }) => verb === "join" && from === "Card"))) &&
      onlyServer.length > 0 &&
      onlyServer.every(({ verb, from }) => verb === "join" && from === "Other") &&
      onlyCore.every((deed) => (deed.verb === "wait" && deed.isIt) || isOwners(deed)),
  },
  {
    judge: "server's fault: a turn that failed holds the owner's words (a proven bad state)",
    fits: ({ name, recorded, state }) =>
      state.bot && name.startsWith("Ended Failed") && /hold (?:Owner|Card)/u.test(recorded),
  },
  {
    judge:
      "server's fault: a Stop that was not the owner's drops or holds the owner's words (a proven bad state)",
    fits: ({ name, recorded, state }) =>
      state.bot &&
      state.stop !== "Owner" &&
      name !== "StopPressed Owner" &&
      /(?:drop|hold) (?:Owner|Card)/u.test(recorded),
  },
  {
    judge: "server's fault: a restart drops what a Bot was about to read (a proven bad state)",
    fits: ({ name, recorded, expected, state }) =>
      state.bot && name === "Restarted" && recorded === "nothing" && expected.startsWith("start "),
  },
  {
    judge: `${NEW_RULE} a failed turn holds nothing on a Bot, the core looks again later`,
    fits: ({ name, recorded, expected, state }) =>
      state.bot &&
      name === "Ended Failed" &&
      recorded === "hold Other" &&
      expected === "nothing, look later",
  },
  {
    judge: `${NEW_RULE} nobody joins a turn that the owner's words wait for`,
    fits: ({ name, recorded, expected, state }) =>
      name === "Arrives Other" &&
      recorded === "join it" &&
      expected === "wait it" &&
      state.msgs.some((msg) => isOwners(msg) && msg.place === "Waiting" && msg.held === "No"),
  },
  {
    judge: `${NEW_RULE} the owner's Stop keeps an unread message in line, today's server drops it`,
    fits: ({ recorded, expected }) =>
      /drop (?:Owner|Card)/u.test(recorded) && /hold (?:Owner|Card)/u.test(expected),
  },
  {
    judge: `${SAME_RULE} a card answer joins a running turn like a typed message (#404)`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.some(({ verb, from }) => verb === "join" && from === "Card") &&
      onlyCore.every(({ verb }) => verb === "join") &&
      onlyServer.every(({ verb, isIt }) => verb === "wait" && isIt),
  },
  {
    judge: `${SAME_RULE} another Bot's card answer joins a running turn (#404)`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.some(({ verb, is }) => verb === "join" && is === "another Bot's card answer") &&
      onlyCore.every(
        (deed) =>
          joinsLater(deed) || (deed.verb === "join" && deed.is === "another Bot's card answer"),
      ) &&
      onlyServer.every(({ verb, is }) => verb === "wait" && is === "another Bot's card answer"),
  },
  {
    judge: "server's fault: news of the Bot's own work waits outside the running turn",
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.some(({ is }) => is !== undefined && JOINS_NOW.has(is)) &&
      onlyCore.every(
        (deed) =>
          joinsLater(deed) ||
          (deed.verb === "join" && deed.is !== undefined && JOINS_NOW.has(deed.is)),
      ) &&
      onlyServer.every(({ verb }) => verb === "wait"),
  },
  {
    judge: `${NEW_RULE} a waiting message that asked to join is offered again whenever a turn could take it, today's server offers it once`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.length > 0 && onlyCore.every(joinsLater) && onlyServer.length === 0,
  },
  {
    judge: `${NEW_RULE} a Stop does not hold a card for the chief of staff`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyServer.length > 0 &&
      onlyServer.every(({ verb, from }) => verb === "hold" && from === "Chief") &&
      onlyCore.every(({ from }) => from === "Chief"),
  },
  {
    judge: `${NEW_RULE} at a known usage limit an automatic message waits for the reset too`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.every(({ verb, stuck }) => verb === "wait" && stuck === "Limit") &&
      onlyServer.length > 0 &&
      onlyServer.every(
        ({ verb, from, stuck }) => verb === "start" && from === "Other" && stuck === "Limit",
      ),
  },
  {
    judge: `${NEW_RULE} a usage limit without a known reset holds nobody back`,
    fits: ({ hasNoKnownReset, onlyCore, onlyServer }) =>
      hasNoKnownReset &&
      onlyCore.some(({ verb }) => verb === "start") &&
      onlyServer.every(({ verb }) => verb === "wait"),
  },
  {
    judge: `${NEW_RULE} the owner's messages start in the order they were written`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.some((deed) => deed.verb === "start" && !deed.isIt && isOwners(deed)) &&
      onlyServer.some((deed) => deed.verb === "start" && deed.isIt && isOwners(deed)),
  },
  {
    judge: `${SAME_RULE} what the owner wrote goes before what others wrote (#335, #402)`,
    fits: ({ onlyCore, onlyServer }) =>
      onlyCore.some((deed) => deed.verb === "start" && isOwners(deed)) &&
      onlyServer.some((deed) => deed.verb === "start" && !isOwners(deed)),
  },
];
const LONG_ENOUGH_TO_ACT_MS = 10_000;

const ENUMS: Partial<Record<keyof OwnerState, ReadonlyArray<string>>> = {
  turn: ["Idle", "Opening", "Running", "Closing", "Stopping", "Resuming"],
  stop: ["No", "Owner", "Other", "Replace"],
  takes: ["Freely", "CutsTools", "Nothing"],
};
const MSG_ENUMS: Record<string, ReadonlyArray<Fact>> = {
  from: ["Owner", "Card", "Chief", "Other"],
  want: ["Now", "Own", "Next", "Stop"],
  held: ["No", "Owner", "Other"],
  stuck: ["No", "Limit", "Blocked"],
  fits: [true, false],
  clash: ["No", "OwnersTurn", "OtherWork"],
};

const CHANGES_ANYTHING_WHEN_TRUE = new Set(["closed"]);

const deedsOf = (step: OwnerStep, decision: Decision): ReadonlyArray<Deed> => {
  const arriving =
    decision.event.kind === "Arrives" ? decision.messageIds[decision.event.msg.id - 1] : undefined;
  const messageOfAction = ({ id }: OwnerAction) => decision.messageIds[id - 1];
  const deeds = step.actions.flatMap((action): ReadonlyArray<Deed> => {
    const message = messageOfAction(action);
    switch (action.kind) {
      case "Start":
        return [{ verb: "start", message }];
      case "Join":
        return [{ verb: "join", message }];
      case "Hold":
        return [{ verb: "hold", message }];
      case "Wait":
        return message === arriving ? [{ verb: "wait", message }] : [];
      case "Resume":
        return [{ verb: "resume" }];
      case "StopTurn":
        return decision.event.kind === "Arrives" ? [{ verb: "stop the turn" }] : [];
      case "Refuse":
        return [{ verb: `refuse ${action.why}` }];
      default:
        return [];
    }
  });
  const held = step.state.msgs.some(
    (message) => decision.messageIds[message.id - 1] === arriving && message.held !== "No",
  );
  return held && arriving !== undefined ? [...deeds, { verb: "hold", message: arriving }] : deeds;
};

const nameDeeds = (deeds: ReadonlyArray<Deed>, decision: Decision) => {
  const arriving = decision.event.kind === "Arrives" ? decision.event.msg : undefined;
  const words = deeds.map(({ verb, message }) => {
    if (message === undefined) return verb;
    const id = decision.messageIds.indexOf(message) + 1;
    if (id === arriving?.id) return `${verb} it`;
    const from = decision.state.msgs.find((candidate) => candidate.id === id)?.from;
    return `${verb} ${from ?? "Other"}`;
  });
  return words.length === 0 ? "nothing" : [...new Set(words)].toSorted().join(", ");
};
const keyOf = (deeds: ReadonlyArray<Deed>) =>
  [...new Set(deeds.map(({ verb, message }) => `${verb} ${message ?? ""}`))].toSorted().join("\n");

const decidingFacts = (core: OwnerCore, decision: Decision): Record<string, Fact> => {
  const { state, event } = decision;
  const key = (input: Parameters<OwnerCore>[0]) => {
    const step = core(input);
    return typeof step === "string" ? step : keyOf(deedsOf(step, decision));
  };
  const said = key({ state, event });
  const facts: Record<string, Fact> = {};
  for (const [name, value] of Object.entries(state)) {
    if (value === false && CHANGES_ANYTHING_WHEN_TRUE.has(name)) continue;
    const others: ReadonlyArray<Fact> =
      typeof value === "boolean" ? [!value] : (ENUMS[name as keyof OwnerState] ?? []);
    if (
      others.some(
        (other) => other !== value && key({ state: { ...state, [name]: other }, event }) !== said,
      )
    )
      facts[name] = value as Fact;
  }
  if (event.kind === "Arrives")
    for (const [name, values] of Object.entries(MSG_ENUMS)) {
      const value = (event.msg as unknown as Record<string, Fact>)[name]!;
      if (
        values.some(
          (other) =>
            other !== value &&
            key({ state, event: { ...event, msg: { ...event.msg, [name]: other } } }) !== said,
        )
      )
        facts[`it.${name}`] = value;
    }
  const waiting = state.msgs.filter(({ place }) => place === "Waiting");
  facts["owner waits in line"] = waiting.some((msg) => isOwners(msg) && msg.held === "No");
  facts["others wait in line"] = waiting.some((msg) => !isOwners(msg) && msg.held === "No");
  return facts;
};

const wordsAbout = (
  decision: Decision,
  step: OwnerStep,
  arriving: string | undefined,
  subject: string | undefined,
): Record<string, Fact> => {
  const it = arriving === undefined ? undefined : messageIn(decision, arriving);
  const other =
    subject === undefined || subject === arriving ? undefined : messageIn(decision, subject);
  const why = step.actions.find(
    ({ kind, id }) => kind === "Wait" && decision.messageIds[id - 1] === arriving,
  )?.why;
  const { rules } = decision.moment;
  return {
    ...(rules === undefined ? {} : { "the server's rules": rules }),
    ...(it === undefined ? {} : { "it is": it.is, "the server says it waits for": it.waitsFor }),
    ...(why === undefined || arriving === undefined ? {} : { "the core says it waits for": why }),
    ...(other === undefined
      ? {}
      : { "the other one is": other.is, "the other one waited for": other.waitsFor }),
  };
};

const aWaitingWakeMayNotStart = (decision: Decision, onlyCore: ReadonlyArray<Named>) =>
  decision.event.kind !== "Arrives" &&
  onlyCore.some(({ verb, is }) => verb === "start" && is === "pull request news with a head");

const compare = (tally: Tally, core: OwnerCore, asked: Decision) => {
  const step = core({ state: asked.state, event: asked.event });
  if (typeof step === "string") return tally.skip(step);
  const planStays = asked.event.kind === "Restarted" && asked.state.turn === "Resuming";
  const withoutPlan = (deeds: ReadonlyArray<Deed>) =>
    planStays ? deeds.filter(({ verb }) => verb !== "resume") : deeds;
  const decision = { ...asked, recorded: withoutPlan(asked.recorded) };
  const expected = withoutPlan(deedsOf(step, decision));
  const looksLater = step.actions.some(({ kind }) => kind === "LookLater");
  if (expected.some(({ message }) => message !== undefined && decision.withdrawn.has(message)))
    return tally.skip("the message was taken back or was no longer current");
  const planned = new Set(expected.map((deed) => keyOf([deed])));
  const done = decision.recorded.filter((deed) => deed.verb !== "wait");
  if (
    decision.cutAfterMs < LONG_ENOUGH_TO_ACT_MS &&
    expected.filter((deed) => deed.verb !== "wait").length > done.length &&
    done.every((deed) => planned.has(keyOf([deed])))
  )
    return tally.skip("something else happened first");
  const isEqual =
    keyOf(expected) === keyOf(decision.recorded) ||
    (looksLater &&
      expected.length === 0 &&
      decision.recorded.every(({ verb }) => verb === "start"));
  const arriving =
    decision.event.kind === "Arrives" ? decision.messageIds[decision.event.msg.id - 1] : undefined;
  const without = (deeds: ReadonlyArray<Deed>, others: ReadonlyArray<Deed>) => {
    const keys = new Set(others.map((deed) => keyOf([deed])));
    return deeds.filter((deed) => !keys.has(keyOf([deed])));
  };
  const named = ({ verb, message }: Deed): Named => {
    const id = message === undefined ? 0 : decision.messageIds.indexOf(message) + 1;
    const isIt = message !== undefined && message === arriving;
    const msg =
      isIt && decision.event.kind === "Arrives"
        ? decision.event.msg
        : decision.state.msgs.find((candidate) => candidate.id === id);
    return {
      verb,
      isIt,
      group: msg?.group ?? 0,
      stuck: msg?.stuck,
      from: msg?.from,
      is: message === undefined ? undefined : messageIn(decision, message)?.is,
    };
  };
  const extra = without(expected, decision.recorded);
  const onlyCore = extra.map(named);
  const onlyServer = without(decision.recorded, expected).map(named);
  if (!isEqual && aWaitingWakeMayNotStart(decision, onlyCore))
    return tally.skip("a pull request wake may still wait for its checks, which no row keeps");
  const names = {
    expected: `${nameDeeds(expected, decision)}${looksLater ? ", look later" : ""}`,
    recorded: nameDeeds(decision.recorded, decision),
  };
  if (decision.guessedWant) tally.guessedWant += 1;
  if (!isEqual && names.expected === names.recorded)
    names.recorded += onlyServer.length === 0 ? " (only one of them)" : " (not the same one)";
  const about = {
    name: decision.name,
    state: decision.state,
    ...names,
    onlyCore,
    onlyServer,
    hasNoKnownReset:
      lastTurn(decision.moment).isLimited && lastTurn(decision.moment).resetAt === undefined,
    sharesAStart: expected.some(
      (deed) =>
        deed.verb === "start" &&
        named(deed).group > 0 &&
        decision.recorded.some((other) => keyOf([other]) === keyOf([deed])),
    ),
  };
  const subject = extra.find(({ message }) => message !== arriving)?.message ?? arriving;
  tally.judged({
    ...names,
    name: decision.name,
    eventId: decision.eventId,
    isEqual,
    explain: () => explain(decision, step),
    subject,
    decidedBy: () => ({
      ...decidingFacts(core, decision),
      ...wordsAbout(decision, step, arriving, subject),
    }),
    judge: KNOWN.find(({ fits }) => fits(about))?.judge,
  });
};

const RECEIPTS = new Set(["codex", "claudeAgent"]);

export interface Machine {
  readonly now: number;
  readonly rulesAt: (at: number) => string;
  readonly resumes: boolean;
  readonly workedBetween: (model: Fields, from: number, to: number) => boolean;
  readonly core: OwnerCore;
}

const ownerDecisionAt = (
  state: State,
  log: ThreadLog,
  at: number,
  machine: Machine,
  arriving?: Fields,
  message?: Fields,
  ended?: Fields,
  isAnOlderDay = false,
): { readonly facts: ReturnType<typeof ownerFacts>; readonly otherModel: () => boolean } => {
  const rows = ownerRows(state, log.items, at, message, ended);
  const { runs, turnItems, thread } = rows;
  const active = runs.findLast(isActiveRun);
  const provider = state.providers.get(active?.providerThreadId ?? "");
  const session = state.sessions.get((provider?.providerSessionId as string | null) ?? "");
  const isLimited = ({ instanceId, model }: ModelSelection) => {
    const limited = usageLimitBlockedRun(
      runs.filter((run) => run.providerInstanceId === instanceId),
      turnItems,
      null,
    );
    const resetAt = limited && latestRootProviderFailure(limited, turnItems)?.resetAt;
    return (
      resetAt != null &&
      Date.parse(resetAt) > at &&
      limited!.modelSelection.model === model &&
      !machine.workedBetween(limited!.modelSelection, timeOf(limited!.completedAt) ?? 0, at)
    );
  };
  const isBlocked =
    orchestrationV2WorktreePending(thread.worktreePath ?? null, runs) ||
    runs.some((run) => run.status === "queued" && run.nukoWorkspaceHeld === true);
  const modelOf = (messageId: string) => {
    const stored = state.messages.get(messageId);
    const run =
      message?.id === messageId
        ? arriving
        : runs.find((candidate) => candidate.userMessageId === messageId);
    const holder = run?.nukoHolder as OwnerRows["runs"][number]["nukoHolder"];
    if (holder !== undefined) return (nukoHeldElsewhere(thread, holder) ?? thread).modelSelection;
    const followsTheThread =
      stored?.followsThreadSelection === true ||
      stored?.delegatedCompletion !== undefined ||
      nukoFollowsModel(thread, stored as never);
    return followsTheThread || run === undefined
      ? thread.modelSelection
      : (run.modelSelection as ModelSelection);
  };
  const position = (run: OwnerRows["runs"][number]) => run.queuePosition ?? run.ordinal;
  const comesBack = new Set(
    turnItems.flatMap((item) =>
      ended !== undefined &&
      item.type === "user_message" &&
      item.status === "pending" &&
      item.runId === ended.id
        ? [item.messageId]
        : [],
    ),
  );
  const line = runs
    .filter(
      (run) =>
        (run.status === "queued" || comesBack.has(run.userMessageId)) && run.nukoGoesAlone !== true,
    )
    .toSorted((left, right) => position(left) - position(right))
    .flatMap((run) => {
      const stored = state.messages.get(run.userMessageId);
      const text = String(stored?.text ?? "").padEnd(Number(stored?.characters ?? 0), "x");
      return stored === undefined || stored.isPrivate === true
        ? []
        : [{ run, message: { ...stored, text } as never }];
    });
  const groups =
    active === undefined && line.length > 1
      ? Effect.runSync(
          nukoTurnGroups(log.sql, thread.id, line, ({ userMessageId }) => modelOf(userMessageId)),
        )
      : new Map<string, number>();
  let otherModel = false;
  const known = {
    resumes: machine.resumes,
    resuming: log.resumes.some(({ from, to }) => from < at && at <= to),
    stuck: (messageId) =>
      isBlocked
        ? "Blocked"
        : active === undefined && isLimited(modelOf(messageId))
          ? "Limit"
          : "No",
    owed: "No",
    confirms: RECEIPTS.has((session?.driver as string | undefined) ?? ""),
    declined: new Set(),
    appliesModelLater: () => {
      otherModel = true;
      return false;
    },
    oneLine: true,
    waitingKeepsItsModel: !isAnOlderDay,
    groups,
  } satisfies OwnerKnown;
  const facts = ownerFacts(rows, known, ended === undefined ? {} : { ended: ended.id as RunId });
  return { facts, otherModel: () => otherModel };
};

const wantInLine = (
  before: State,
  log: ThreadLog,
  at: number,
  machine: Machine,
  message: Fields,
  run: Fields,
) => {
  const state = copyOf(before);
  state.runs.set(run.id as string, { ...run, status: "queued" });
  state.messages.set(message.id as string, message);
  const { facts } = ownerDecisionAt(state, log, at, machine);
  return facts.state.msgs[facts.messageIds.indexOf(message.id as string)]?.want ?? "Own";
};

const isGuess = (message: Fields, run: Fields | undefined) =>
  run?.explicitQueue !== true &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined;

const isOfAMemorySave = (state: State, last: Fields | undefined) => {
  for (let run = last; run !== undefined;) {
    if (String(run.userMessageId).startsWith("pre-compact-flush:")) return true;
    const earlier = CONTINUES.map((name) => run?.[name]).find((id) => id !== undefined);
    run = state.runs.get(earlier as string);
  }
  return false;
};

const ENDINGS = new Set(["completed", "failed", "interrupted", "cancelled"]);

export const replayOwner = (
  log: ThreadLog,
  since: number,
  restarts: ReadonlyArray<{ readonly sequence: number; readonly at: number }>,
  machine: Machine,
  tally: Tally,
) => {
  const { groups, items } = log;
  const state = copyOf(log.baseline);
  const isArrival = (group: Group) =>
    group[0]!.command !== null &&
    !/^command:(?:unread-steer|deferred-steer|system:|runtime-reconcile)/u.test(group[0]!.command);
  const goesOn = (group: Group, names: ReadonlyArray<string>) =>
    group.some(({ created, row }) => created && names.some((name) => row[name] !== undefined));
  const resumes = (group: Group) =>
    goesOn(group, ["restartContinuationOfRunId", "usageLimitContinuationOfRunId"]);
  const continues = (group: Group) =>
    resumes(group) || goesOn(group, ["manualContinuationOfRunId"]);
  const newMessage = (group: Group, known: State) =>
    isArrival(group) && !continues(group)
      ? group.find(({ kind, row }) => kind === "message" && !known.messages.has(row.id as string))
      : undefined;
  const endOf = (group: Group, known: State) =>
    group.find(({ kind, row }) => {
      const before = kind === "run" ? known.runs.get(row.id as string) : undefined;
      return (
        before !== undefined &&
        ["starting", "running", "waiting", "preparing"].includes(before.status as string) &&
        ENDINGS.has(row.status as string)
      );
    });
  const typeOf = (group: Group) => {
    const command = group[0]!.command ?? "";
    return command.startsWith("command:deferred-steer") ? undefined : log.commands.get(command);
  };
  const stopOf = (group: Group) =>
    STOPS.has(typeOf(group) ?? "")
      ? items.stops.find((stop) => timeOf(stop.startedAt) === group[0]!.at)
      : undefined;

  const laterFrom =
    (index: number) =>
    (message: string): Later => {
      let isWaiting = false;
      for (const event of groups.slice(index).flat()) {
        const { kind, row, at } = event;
        if (kind === "message" && row.id === message && row.runId !== null) {
          const opened = [...log.rows.runs.values()].some(
            (run) => run.id === row.runId && run.userMessageId === message,
          );
          if (!opened) return { did: "it joined a turn", at };
        }
        if (kind !== "run" || row.userMessageId !== message) continue;
        if (row.status === "queued") isWaiting = true;
        else if (["preparing", "starting", "running"].includes(row.status as string))
          return { did: "its own turn started", at };
        else if (isWaiting && ENDINGS.has(row.status as string))
          return { did: "it was taken back", at };
      }
      return { did: "nothing in the log", at: undefined };
    };
  const momentAt = (at: number, rows: State, index: number): Moment => ({
    at,
    now: machine.now,
    rows,
    sinceServerStart: restarts.findLast((restart) => restart.at <= at)?.at,
    rules: machine.rulesAt(at),
    later: laterFrom(index),
    resumes: log.resumes,
    errors: items.errors,
  });

  const latest: Array<number> = [];
  for (const group of groups) latest.push(Math.max(latest.at(-1) ?? 0, group[0]!.at));

  const serverDidAfter = (index: number, before: State, restart: number, isRestart = false) => {
    const known = copyOf(before);
    const deeds: Array<Deed> = [];
    const withdrawn = new Set<string>();
    let cutAfterMs = Number.POSITIVE_INFINITY;
    let nextThing = "nothing in the log";
    const from = Math.max(groups[index]?.[0]?.at ?? restart, restart, latest[index - 1] ?? 0);
    for (let next = index; next < groups.length; next++) {
      const group = groups[next]!;
      const first = group[0]!;
      if (next > index || isRestart) {
        const isUnknownMessage = group.some(
          ({ kind, row }) => kind === "message" && !known.messages.has(row.id as string),
        );
        const cut = restarts.some(
          ({ sequence }) =>
            next > index && sequence >= groups[next - 1]![0]!.sequence && sequence < first.sequence,
        )
          ? "the server started again"
          : newMessage(group, known) !== undefined || (isUnknownMessage && !resumes(group))
            ? "another message came"
            : endOf(group, known) !== undefined &&
                !(first.command ?? "").startsWith("command:runtime-reconcile")
              ? "a turn ended"
              : typeOf(group);
        if (cut !== undefined) {
          nextThing = cut;
          cutAfterMs = first.at - from;
          break;
        }
      }
      const opened = openedIn(group, known);
      for (const event of group) {
        const { row, kind } = event;
        if (kind === "run") {
          const old = known.runs.get(row.id as string);
          const message = row.userMessageId as string;
          if (row.restartContinuationOfRunId !== undefined && old === undefined)
            deeds.push({ verb: "resume", at: event.at });
          else if (
            old?.status === "queued" &&
            ["preparing", "starting", "running"].includes(row.status as string)
          )
            deeds.push({ verb: "start", message, at: event.at });
          else if (old?.status === "queued" && ENDINGS.has(row.status as string))
            withdrawn.add(message);
          else if (row.status === "queued" && row.queueHeld === true && old?.queueHeld !== true)
            deeds.push({ verb: "hold", message, at: event.at });
          else if (
            old?.queueHeld === true &&
            row.queueHeld !== true &&
            deeds.some((deed) => deed.verb === "hold" && deed.message === message)
          )
            deeds.splice(
              0,
              deeds.length,
              ...deeds.filter((deed) => !(deed.verb === "hold" && deed.message === message)),
            );
        }
        if (kind === "message") {
          const old = known.messages.get(row.id as string);
          const target = known.runs.get(row.runId as string);
          if (
            old !== undefined &&
            old.runId !== row.runId &&
            target !== undefined &&
            target.userMessageId !== row.id
          ) {
            const message = row.id as string;
            deeds.push({
              verb: opened.has(row.runId) ? "start" : "join",
              message,
              at: event.at,
            });
          }
        }
        apply(known, event);
      }
      if (deeds.some(({ verb }) => verb === "start" || verb === "resume")) break;
    }
    for (const { verb, message } of deeds)
      if (message !== undefined && (verb === "start" || verb === "join")) withdrawn.delete(message);
    return { deeds, withdrawn, cutAfterMs, nextThing };
  };

  const decide = (
    name: string,
    index: number,
    before: State,
    at: number,
    eventId: string,
    event: (facts: ReturnType<typeof ownerFacts>) => OwnerEvent,
    {
      dropped = [],
      ended,
    }: { readonly dropped?: ReadonlyArray<Deed>; readonly ended?: Fields } = {},
  ) => {
    const over = copyOf(before);
    if (ended !== undefined) {
      for (const change of groups[index]!) apply(over, change);
      for (const stop of items.stops)
        if (stop.runId === ended.id && (timeOf(stop.startedAt) ?? 0) <= at)
          over.pressed.add(stop.id);
    }
    const { facts, otherModel } = ownerDecisionAt(
      over,
      log,
      at,
      machine,
      undefined,
      undefined,
      ended,
    );
    if (facts.state.msgs.length === 0 && name !== "Restarted") return;
    if (otherModel()) return tally.skip("a message names another model");
    const { deeds, withdrawn, cutAfterMs, nextThing } = serverDidAfter(
      index,
      before,
      at,
      name === "Restarted",
    );
    compare(tally, machine.core, {
      name,
      eventId,
      state: facts.state,
      event: event(facts),
      messageIds: facts.messageIds,
      recorded: [...deeds, ...dropped],
      guessedWant: false,
      withdrawn,
      cutAfterMs,
      nextThing,
      moment: momentAt(at, before, index),
    });
  };

  const arrival = (index: number, group: Group, message: LogEvent) => {
    const run = group.find(
      ({ created, row }) => created && row.userMessageId === message.row.id,
    )?.row;
    const { facts, otherModel } = ownerDecisionAt(
      state,
      log,
      message.at,
      machine,
      run,
      message.row,
    );
    const isMine = nukoIsOwnerMessage(message.row as never);
    const joins = run === undefined;
    if (joins && state.runs.get(message.row.runId as string) === undefined)
      return tally.skip("a message without a turn");
    const stop = items.stops.find(
      (item) =>
        STOPPED_FOR_A_MESSAGE.includes(item.message as string) &&
        timeOf(item.startedAt) === message.at,
    );
    const target = joins
      ? group.find(({ kind, row }) => kind === "run" && row.id === message.row.runId)?.row
      : undefined;
    const cutsTurn =
      (stop !== undefined && facts.state.turn !== "Idle") ||
      (target !== undefined &&
        target.activeAttemptId !== state.runs.get(message.row.runId as string)?.activeAttemptId);
    const want =
      joins || run.status !== "queued"
        ? "Now"
        : wantInLine(state, log, message.at, machine, message.row, run);
    const event = facts.arrives(message.row as never, {
      want: cutsTurn ? "Stop" : want,
      ...(run === undefined ? {} : (run as object)),
    });
    if (otherModel()) return tally.skip("a message names another model");
    const id = message.row.id as string;
    const next =
      facts.state.turn === "Idle"
        ? serverDidAfter(index, state, message.at)
        : {
            deeds: [],
            withdrawn: new Set<string>(),
            cutAfterMs: Number.POSITIVE_INFINITY,
            nextThing: "not looked at, a turn was there",
          };
    const started = next.deeds.filter((deed) => deed.verb === "start");
    const startsNow = run !== undefined && run.status !== "queued";
    const verb =
      startsNow || started.some((deed) => deed.message === id)
        ? "start"
        : joins && !cutsTurn
          ? "join"
          : "wait";
    compare(tally, machine.core, {
      name: `Arrives ${isMine ? (event.kind === "Arrives" ? event.msg.from : "Owner") : "Other"}`,
      eventId: message.eventId,
      state: facts.state,
      event,
      messageIds: facts.messageIds,
      recorded: [
        { verb, message: id },
        ...(run?.queueHeld === true ? [{ verb: "hold", message: id }] : []),
        ...(cutsTurn ? [{ verb: "stop the turn" }] : []),
        ...started.filter((deed) => deed.message !== id),
      ],
      guessedWant: !cutsTurn && want === "Own" && isGuess(message.row, run),
      withdrawn: next.withdrawn,
      cutAfterMs: next.cutAfterMs,
      nextThing: next.nextThing,
      moment: {
        ...momentAt(message.at, state, index),
        arriving: { message: message.row, run },
      },
    });
  };

  let previous = 0;
  for (const [index, group] of groups.entries()) {
    const first = group[0]!;
    const counts = first.at >= since;
    const isKnown = first.sequence > log.knownFrom;
    const starts = restarts.filter(
      ({ sequence }) => sequence >= previous && sequence < first.sequence,
    );
    previous = first.sequence;
    const restart = starts.at(-1);
    if (counts && restart !== undefined && restart.at >= since) {
      const lastRun = [...state.runs.values()]
        .filter((run) => run.startedAt != null)
        .reduce<Fields | undefined>(
          (last, run) => (Number(run.ordinal) > Number(last?.ordinal ?? -1) ? run : last),
          undefined,
        );
      if (isOfAMemorySave(state, lastRun))
        tally.skip("the server alone decides whether a memory save goes on after a restart");
      else if (isKnown)
        decide("Restarted", index, state, restart.at, `${first.eventId} restart`, () => ({
          kind: [...state.runs.values()].some((run) => isSaving(run) && isActiveRun(run as never))
            ? "Look"
            : "Restarted",
        }));
      else tally.skip("the log starts later");
    }
    const reconciles = (first.command ?? "").startsWith("command:runtime-reconcile");
    const message = newMessage(group, state);
    const end = reconciles ? undefined : endOf(group, state);
    const stop = stopOf(group);
    const type = typeOf(group);
    const runs = group.find(({ kind, row }) => {
      if (
        kind !== "turn" ||
        row.status !== "running" ||
        state.turns.get(row.id as string)?.status === "running"
      )
        return false;
      return [...state.runs.values()].some(
        (run) => run.activeAttemptId === row.runAttemptId && isActiveRun(run as never),
      );
    });
    if (counts && (message ?? end ?? stop ?? type ?? runs) !== undefined) {
      if (!isKnown) tally.skip("the log starts later");
      else if (message !== undefined) arrival(index, group, message);
      else if (end !== undefined) {
        const run = end.row;
        const stopped = items.stops.some(
          (item) => item.runId === run.id && (timeOf(item.startedAt) ?? 0) <= end.at,
        );
        const failure = items.errors.find((item) => item.runId === run.id)?.failure as
          | Fields
          | undefined;
        const resetAt = failure?.class === "usage_limit" ? failure.resetAt : undefined;
        const how =
          stopped || run.status === "interrupted" || run.status === "cancelled"
            ? "Stopped"
            : run.status === "completed"
              ? "Completed"
              : typeof resetAt === "string" && Date.parse(resetAt) > end.at
                ? "Limit"
                : "Failed";
        const dropped = [...state.messages.values()].flatMap((joined): ReadonlyArray<Deed> => {
          const item = inputOf(items, joined);
          return joined.runId === run.id &&
            run.userMessageId !== joined.id &&
            item?.status === "cancelled"
            ? [{ verb: "drop", message: joined.id as string }]
            : [];
        });
        decide(
          `Ended ${how}`,
          index,
          state,
          end.at,
          end.eventId,
          () => ({ kind: "Ended", run: run.ordinal as number, how }),
          { dropped, ended: run },
        );
      } else if (stop !== undefined) {
        const run = state.runs.get(stop.runId as string);
        const by = stop.stoppedBy === undefined ? "Owner" : "Other";
        if (run !== undefined)
          decide(`StopPressed ${by}`, index, state, first.at, first.eventId, () => ({
            kind: "StopPressed",
            run: run.ordinal as number,
            by,
          }));
      } else if (type === "queue.resume")
        decide("Release Owner", index, state, first.at, first.eventId, () => ({
          kind: "Release",
          by: "Owner",
        }));
      else if (runs !== undefined) {
        const run = [...state.runs.values()].find(
          (candidate) => candidate.activeAttemptId === runs.row.runAttemptId,
        )!;
        decide("Runs", index, state, first.at, first.eventId, () => ({
          kind: "Runs",
          run: run.ordinal as number,
        }));
      }
    }
    const opened = openedIn(group, state);
    for (const event of group) {
      const { kind, row } = event;
      if (kind === "message" && opened.has(row.runId))
        state.along.add(`${row.id as string} ${row.runId as string}`);
      apply(state, event);
    }
    if (stop !== undefined) state.pressed.add(stop.id);
  }
};

const setBackByTheirTimes = (rows: State, at: number): State => {
  const past = (value: unknown) => (timeOf(value) ?? Number.POSITIVE_INFINITY) <= at;
  const runs = [...rows.runs.values()].flatMap((run) => {
    if (!past(run.requestedAt)) return [];
    const status = past(run.completedAt) ? run.status : past(run.startedAt) ? "running" : "queued";
    return [[run.id as string, { ...run, status }] as const];
  });
  const turns = [...rows.turns.values()].flatMap((turn) =>
    past(turn.startedAt)
      ? [
          [
            turn.id as string,
            { ...turn, status: past(turn.completedAt) ? turn.status : "running" },
          ] as const,
        ]
      : [],
  );
  const requests = [...rows.requests.values()].flatMap((request) =>
    past(request.createdAt)
      ? [
          [
            request.id as string,
            { ...request, status: past(request.resolvedAt) ? request.status : "pending" },
          ] as const,
        ]
      : [],
  );
  return {
    ...rows,
    runs: new Map(runs),
    turns: new Map(turns),
    requests: new Map(requests),
    messages: new Map([...rows.messages].filter(([, message]) => past(message.createdAt))),
  };
};

export const replayOldOwnerMessages = (
  log: ThreadLog,
  since: number,
  until: number,
  machine: Machine,
  tally: Tally,
) => {
  for (const message of log.rows.messages.values()) {
    const at = timeOf(message.createdAt) ?? 0;
    if (at < since || at >= until || !nukoIsOwnerMessage(message as never)) continue;
    const run = log.rows.runs.get(message.runId as string);
    if (run === undefined) {
      tally.skip("a message without a turn");
      continue;
    }
    const opens = run.userMessageId === message.id;
    const startedAt = timeOf(run.startedAt);
    if (opens && startedAt === undefined) {
      tally.skip("the message never ran, so old rows do not tell whether it waited");
      continue;
    }
    const state = setBackByTheirTimes(log.rows, at - 1);
    const { facts, otherModel } = ownerDecisionAt(
      state,
      log,
      at,
      machine,
      opens ? run : undefined,
      message,
      undefined,
      true,
    );
    const { turn, msgs } = facts.state;
    if (turn === "Opening" || turn === "Closing") {
      tally.skip("the turn was only starting or finishing, which old rows do not tell apart");
      continue;
    }
    if (turn === "Idle" && msgs.length > 0) {
      tally.skip("an earlier message was starting or held, which old rows do not tell apart");
      continue;
    }
    const waited =
      opens &&
      [...log.rows.runs.values()].some((other) => {
        const from = timeOf(other.startedAt);
        const until = timeOf(other.completedAt) ?? Number.POSITIVE_INFINITY;
        return other !== run && from !== undefined && from < startedAt! && until > at;
      });
    const want = waited ? wantInLine(state, log, at, machine, message, run) : "Now";
    const event = facts.arrives(message as never, { want, ...(opens ? run : {}) });
    if (otherModel()) {
      tally.skip("a message names another model");
      continue;
    }
    compare(tally, machine.core, {
      name: `Arrives ${event.kind === "Arrives" ? event.msg.from : "Owner"}`,
      eventId: `row ${message.id as string}`,
      state: facts.state,
      event,
      messageIds: facts.messageIds,
      recorded: [
        { verb: !opens ? "join" : waited ? "wait" : "start", message: message.id as string },
      ],
      guessedWant: want === "Own" && isGuess(message, run),
      withdrawn: new Set(),
      cutAfterMs: Number.POSITIVE_INFINITY,
      nextThing: "not looked at, an older day",
      moment: {
        at,
        now: machine.now,
        rows: state,
        sinceServerStart: undefined,
        arriving: { message, run: opens ? run : undefined },
      },
    });
  }
};
