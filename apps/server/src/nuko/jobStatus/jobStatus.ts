import { CommandId, EventId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  NUKO_JOB_STATUS_OUTPUT_KEY,
  NUKO_JOB_STATUS_SHOWN_MAX,
  NukoJob,
  type NukoJobState,
  type NukoJobStatus,
} from "@t3tools/contracts/nuko/jobStatus";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { askedOffTheRecord } from "../botChat/heldCards.ts";
import { formatOwnerClockAndZone, formatOwnerTime } from "../dayReview/time.ts";
import { OPEN_WORK_THRESHOLDS } from "../openWork/thresholds.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import {
  askingsOf,
  type CardRow,
  decodeMerged,
  ensureOrderWorkers,
  openOrders,
  orderOfTurn,
  rowsOfOrders,
  runOfOrder,
} from "./cardOrders.ts";
import { lastTurnEndedAt } from "./mergedParts.ts";
import { ensureOrderNames, namedOrder } from "./orderName.ts";

interface StatusRow {
  readonly item_id: string;
  readonly version: number;
  readonly anchored_at: string;
  readonly jobs_json: string;
  readonly text: string;
}

const SavedJobs = Schema.fromJsonString(Schema.Array(NukoJob));
const decodeJobs = Schema.decodeUnknownEffect(SavedJobs);
const encodeJobs = Schema.encodeEffect(SavedJobs);

const SYNC_WAIT_MS = 5_000;

const ensureTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_job_status (
    bot_thread_id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    anchored_at TEXT NOT NULL,
    jobs_json TEXT NOT NULL DEFAULT '[]',
    text TEXT NOT NULL DEFAULT ''
  )
`;

const stateOf = (rows: ReadonlyArray<CardRow>, now: number): NukoJobState => {
  const live = rows.filter((row) => row.state === "running");
  const running = live.filter((row) => row.waits_on_checks !== 1);
  if (running.length > 0)
    return running.every(
      (row) => now - Date.parse(row.last_activity_at) >= OPEN_WORK_THRESHOLDS.stalledMs,
    )
      ? "quiet"
      : "running";
  if (rows.some((row) => row.state === "needsInput")) return "needsInput";
  if (live.length > 0) return "waiting";
  if (rows.some((row) => row.state === "ended")) return "ended";
  const last = rows.reduce((left, right) => (right.changed_at > left.changed_at ? right : left));
  return last.state === "closed" ? "closed" : "reported";
};

const waitsOnChecks = (shell: OrchestrationV2ThreadShell) => {
  const tasks = shell.pendingBackgroundTasks ?? [];
  return shell.activeRunId === null && tasks.length > 0 && tasks.every(isPullRequestWatchTask);
};

type Merged = Effect.Success<ReturnType<typeof decodeMerged>>;

const mergedIn = (shell: OrchestrationV2ThreadShell): Merged =>
  (shell.pullRequests ?? []).filter(({ snapshot }) => snapshot?.state === "merged");

const STATE_WORDS: Record<"running" | "needsInput" | "quiet", string> = {
  running: "Working.",
  needsInput: "A worker waits for an answer.",
  quiet: "No news for a while.",
};

const isOver = (state: NukoJobState) => state === "reported" || state === "closed";

const stateWords = ({ state, newsAt, movedAt }: NukoJob, bot: string) => {
  const since = newsAt === undefined ? "" : ` since ${formatOwnerTime(newsAt)}`;
  if (state === "ended") return `Waiting for ${bot}.`;
  if (state === "reported") return `Reported at ${formatOwnerClockAndZone(movedAt)}.`;
  if (state === "closed") return `Closed at ${formatOwnerClockAndZone(movedAt)}.`;
  if (state === "waiting") return `Nothing running${since}.`;
  return STATE_WORDS[state];
};

const nukoJobStatusText = ({ jobs, more = 0 }: NukoJobStatus, bot: string): string => {
  return [
    ...jobs.map((job) => {
      const { title, partsReady: ready = 0 } = job;
      const parts = ready === 0 ? "" : ` ${ready} ${ready === 1 ? "part" : "parts"} ready.`;
      return `**${title}:** ${stateWords(job, bot)}${parts}`;
    }),
    ...(more > 0 ? [`And ${more} more.`] : []),
  ].join("\n\n");
};

const shownStatus = (jobs: ReadonlyArray<NukoJob>): NukoJobStatus => {
  const ordered = jobs.toSorted((left, right) => right.movedAt.localeCompare(left.movedAt));
  const more = ordered.length - NUKO_JOB_STATUS_SHOWN_MAX;
  return {
    jobs: ordered.slice(0, NUKO_JOB_STATUS_SHOWN_MAX),
    ...(more > 0 ? { more } : {}),
  };
};

export const makeNukoJobStatus = Effect.fn("NukoJobStatus.make")(function* (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getThreadRecords"
  >;
  readonly eventSink: Pick<EventSink.EventSinkV2["Service"], "write">;
  readonly newId: Effect.Effect<string>;
  readonly isOn: Effect.Effect<boolean>;
}) {
  const { sql, projections, eventSink } = deps;
  yield* ensureTable(sql).pipe(
    Effect.andThen(ensureOrderWorkers(sql)),
    Effect.andThen(ensureOrderNames(sql)),
    Effect.ignoreCause({ log: true }),
  );
  const writing = yield* Semaphore.make(1);
  const lines = new Map<ThreadId, string>();

  const ordersWords = new Map<string, ReadonlyArray<OrchestrationV2ConversationMessage>>();
  const messagesOf = Effect.fnUntraced(function* (
    botThreadId: ThreadId,
    runId: RunId,
    activeRunId: RunId | null,
  ) {
    const known = ordersWords.get(runId);
    if (known !== undefined) return known;
    const { messages } = yield* projections.getThreadRecords(botThreadId, ["messages"], {
      messageRunIds: [runId],
      messageRoles: ["user"],
    });
    if (runId === activeRunId) return messages;
    if (ordersWords.size >= 200) ordersWords.clear();
    ordersWords.set(runId, messages);
    return messages;
  });

  const latestRuns = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs"], { latestRunLimit: 8 })
      .pipe(Effect.map(({ runs }) => runs));

  const isAnyPrivate = Effect.fnUntraced(function* (
    botThreadId: ThreadId,
    runs: ReadonlyArray<string>,
    otherwiseAt: string,
    activeRunId: RunId | null,
  ) {
    for (const run of runs) {
      const words = yield* messagesOf(botThreadId, RunId.make(run), activeRunId);
      const [first] = words;
      const at = first === undefined ? otherwiseAt : DateTime.formatIso(first.createdAt);
      if (yield* askedOffTheRecord(sql, botThreadId, at, words)) return true;
    }
    return false;
  });

  const shownRows = Effect.fnUntraced(
    function* (
      botThreadId: ThreadId,
      rows: ReadonlyArray<CardRow>,
      words: ReadonlyArray<OrchestrationV2ConversationMessage>,
      activeRunId: RunId | null,
    ) {
      const merged: Array<Merged[number]> = [];
      const askings = yield* askingsOf(
        sql,
        botThreadId,
        rows.map((row) => row.thread_id),
      );
      const shown: Array<CardRow> = [];
      for (const row of rows) {
        const shell =
          row.environment_id === ""
            ? yield* projections.getThreadShell(ThreadId.make(row.thread_id))
            : null;
        if (nukoIsBot(shell, true)) continue;
        if (yield* askedOffTheRecord(sql, botThreadId, row.started_at, words)) continue;
        const others = askings.flatMap(({ environment_id, thread_id, run_id }) =>
          environment_id === row.environment_id &&
          thread_id === row.thread_id &&
          run_id !== runOfOrder(row.order_id)
            ? run_id
            : [],
        );
        if (yield* isAnyPrivate(botThreadId, others, row.started_at, activeRunId)) continue;
        shown.push(
          shell === null
            ? row
            : {
                ...row,
                state: row.state === "ended" && shell.activeRunId !== null ? "running" : row.state,
                waits_on_checks: waitsOnChecks(shell) ? 1 : 0,
                last_turn_ended_at: lastTurnEndedAt(yield* latestRuns(shell.id)) ?? null,
              },
        );
        if (shell !== null) merged.push(...mergedIn(shell));
        else if (row.merged_json !== null) merged.push(...(yield* decodeMerged(row.merged_json)));
      }
      return { rows: shown, merged };
    },
    Effect.catchCause((cause) =>
      Effect.logError("Could not read whether an order may show in the status.", { cause }).pipe(
        Effect.as({ rows: [], merged: [] }),
      ),
    ),
  );

  const orderNow = Effect.fnUntraced(
    function* (botThreadId: ThreadId, activeRunId: RunId | null, now: number) {
      if (activeRunId === null) return null;
      const turn = yield* orderOfTurn(sql, projections, botThreadId, activeRunId);
      const at = DateTime.formatIso(DateTime.makeUnsafe(now));
      if (yield* isAnyPrivate(botThreadId, turn.asked, at, activeRunId)) return null;
      return turn.given ?? turn.behind;
    },
    Effect.orElseSucceed(() => null),
  );

  const jobsNow = Effect.fnUntraced(function* (
    botThreadId: ThreadId,
    activeRunId: RunId | null,
    before: ReadonlyArray<NukoJob>,
    open: ReadonlyArray<string>,
    now: number,
  ) {
    const known = new Map(before.map((job) => [job.id, job]));
    const orders = new Set([...known.keys(), ...open]);
    if (orders.size === 0) return [];
    const inTurn = yield* orderNow(botThreadId, activeRunId, now);
    const all = yield* rowsOfOrders(sql, botThreadId, [...orders]);
    const jobs: Array<NukoJob> = [];
    for (const order of orders) {
      const saved = known.get(order);
      const stored = all.filter((row) => row.order_id === order);
      const title = yield* namedOrder(sql, botThreadId, order);
      if (title === undefined) continue;
      const words = yield* messagesOf(botThreadId, runOfOrder(order), activeRunId);
      const { rows, merged } = yield* shownRows(botThreadId, stored, words, activeRunId);
      const first = rows[0];
      if (first === undefined) continue;
      const givenAt = words
        .filter(nukoIsOwnerMessage)
        .map(({ createdAt }) => DateTime.formatIso(createdAt))
        .toSorted();
      const startedAt =
        saved?.startedAt ?? [first.started_at, ...givenAt.slice(0, 1)].toSorted().at(-1)!;
      if (
        saved === undefined &&
        now - Date.parse(startedAt) < OPEN_WORK_THRESHOLDS.jobStatusAfterMs
      )
        continue;
      const own = merged.filter(({ linkedAt }) => Date.parse(linkedAt) >= Date.parse(startedAt));
      const ready = Math.max(new Set(own.map(({ url }) => url)).size, saved?.partsReady ?? 0);
      const moved = rows.map((row) => Date.parse(row.changed_at));
      const botIsOnIt = order === inTurn || order.startsWith(`${inTurn}#`);
      const workersState = stateOf(rows, now);
      const movedAt = Math.max(...moved);
      const moment = DateTime.formatIso(DateTime.makeUnsafe(movedAt));
      const newsAt = isOver(workersState)
        ? moment
        : rows
            .flatMap(
              (row) =>
                row.last_turn_ended_at ??
                row.ended_at ??
                (workersState === "waiting" ? [] : row.last_activity_at),
            )
            .toSorted()
            .at(-1);
      const justEnded =
        workersState === "waiting" &&
        newsAt !== undefined &&
        now - Date.parse(newsAt) < OPEN_WORK_THRESHOLDS.jobStatusWorkingForMs;
      const isWorking = !isOver(workersState) && (botIsOnIt || justEnded);
      const state = isWorking ? "running" : workersState;
      if (isOver(state) && now - movedAt >= OPEN_WORK_THRESHOLDS.jobStatusLeavesAfterMs) continue;
      jobs.push({
        id: order,
        title,
        state,
        startedAt,
        movedAt: moment,
        ...(state === "running" || newsAt === undefined ? {} : { newsAt }),
        ...(ready === 0 ? {} : { partsReady: ready }),
      });
    }
    return jobs.toSorted((left, right) => left.startedAt.localeCompare(right.startedAt));
  });

  const sync = Effect.fn("NukoJobStatus.sync")(function* (botThreadId: ThreadId) {
    const now = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
    const [saved] = yield* sql<Pick<StatusRow, "anchored_at" | "jobs_json" | "text">>`
      SELECT anchored_at, jobs_json, text FROM nuko_job_status
      WHERE bot_thread_id = ${botThreadId}
    `;
    const isOn = yield* deps.isOn;
    const open = isOn ? yield* openOrders(sql, botThreadId) : [];
    const emptyText = isOn ? "No open work right now." : "The status card is switched off.";
    const showsNothing =
      saved === undefined || (saved.jobs_json === "[]" && saved.text === emptyText);
    if (showsNothing && open.length === 0) return;
    const before = saved === undefined ? [] : yield* decodeJobs(saved.jobs_json);
    const bot = yield* projections.getThreadShell(botThreadId);
    const jobs = isOn
      ? yield* jobsNow(botThreadId, bot?.activeRunId ?? null, before, open, now)
      : [];
    if (saved === undefined && jobs.length === 0) return;
    const lineAt = bot?.botConfig?.chatLine?.at;
    const moves =
      saved !== undefined &&
      jobs.length > 0 &&
      lineAt !== undefined &&
      Date.parse(lineAt) > Date.parse(saved.anchored_at);
    const jobsJson = yield* encodeJobs(jobs);
    const status = shownStatus(jobs);
    const text = nukoJobStatusText(status, bot?.title ?? "the Bot") || emptyText;
    if (saved !== undefined && !moves && saved.jobs_json === jobsJson && saved.text === text)
      return;

    const anchoredAt = saved === undefined || moves ? nowIso : saved.anchored_at;
    const [claimed] = yield* sql<Pick<StatusRow, "item_id" | "version">>`
      INSERT INTO nuko_job_status (bot_thread_id, item_id, version, anchored_at)
      VALUES (${botThreadId}, ${`nuko-job-status:${yield* deps.newId}`}, 1, ${anchoredAt})
      ON CONFLICT (bot_thread_id) DO UPDATE SET version = version + 1
      RETURNING item_id, version
    `;
    if (claimed === undefined) return;
    const { item_id: itemId, version } = claimed;
    const id = TurnItemId.make(itemId);
    const commandId = CommandId.make(`${itemId}:${version}`);
    const anchored = DateTime.makeUnsafe(anchoredAt);
    yield* eventSink.write({
      commandId,
      ...(moves ? { moveTurnItemToEnd: id } : {}),
      events: [
        {
          id: EventId.make(`${itemId}:${version}`),
          type: "turn-item.updated",
          threadId: botThreadId,
          occurredAt: DateTime.makeUnsafe(now),
          payload: {
            id,
            threadId: botThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: anchored,
            completedAt: anchored,
            updatedAt: DateTime.makeUnsafe(now),
            type: "dynamic_tool",
            toolName: `mcp__t3-code__${SEND_TO_USER_TOOL_NAME}`,
            input: {},
            output: {
              sentMessage: text,
              [NUKO_JOB_STATUS_OUTPUT_KEY]: status,
            },
          },
        },
      ],
    });
    yield* sql`
      UPDATE nuko_job_status
      SET anchored_at = ${anchoredAt}, jobs_json = ${jobsJson}, text = ${text}
      WHERE bot_thread_id = ${botThreadId}
    `;
  });

  const syncOne = (botThreadId: ThreadId) =>
    sync(botThreadId).pipe(writing.withPermits(1), Effect.ignoreCause({ log: true }));

  const onDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type !== "thread.metadata-updated") return;
    const at = event.payload.botConfig?.chatLine?.at;
    if (at === undefined || lines.get(event.threadId) === at) return;
    if (lines.size >= 2_000) lines.clear();
    lines.set(event.threadId, at);
    yield* syncAll([event.threadId]);
  });

  const syncAll = (botThreadIds: ReadonlyArray<ThreadId>) =>
    Effect.forEach(botThreadIds, syncOne, { discard: true }).pipe(
      Effect.timeoutOption(SYNC_WAIT_MS),
      Effect.asVoid,
    );

  return { syncAll, onDomainEvent };
});
