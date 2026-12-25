import { RunId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { nukoAnswerTurnItemTypes, nukoRunAnswerText } from "../botChat/replyToSender.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { ownerMessageIsDecided } from "../memory/offTheRecord/decided.ts";
import { botDecidesOffTheRecord } from "../memory/offTheRecord/switch.ts";
import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";
import {
  LOOKBACK_MS,
  type PrivateThreads,
  readMessage,
  type SaidMessage,
} from "./privateThreads.ts";
import type {
  DayReviewLeftover,
  DayReviewLeftoverCheck,
  DayReviewMachine,
  DayReviewPullRequest,
  DayReviewRoutineRun,
  DayReviewThread,
  HiddenBy,
} from "./types.ts";

/** Threads one machine contributes at most; the newest stay. */
const DAY_REVIEW_MAX_THREADS_PER_MACHINE = 400;
/** Linked threads read in full at most per machine; the rest keep their list metadata. */
const LINKED_DETAIL_READS = 80;
const LINKED_LIST_PAGES = 6;
const BRIEF_MAX_CHARS = 2_000;
const REPORT_MAX_CHARS = 2_400;
const OWNER_MAX_CHARS = 800;
const OWNER_MAX_MESSAGES = 10;
const IN_CHUNK = 400;
const REVIEW_PREFIX = "Act as the review sub-agent";

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeTurnItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

/** Masked, whitespace-collapsed and cut text; a text that holds a secret is withheld whole. */
const reviewText = (raw: string, max: number): { text: string; masked: boolean } => {
  if (raw.trim() === "") return { text: "", masked: false };
  if (holdsSecret(raw)) return { text: "[withheld: it held a secret]", masked: true };
  const masked = maskSecretsIn(raw);
  const text = masked.text.replace(/\s+/gu, " ").trim();
  return {
    text: text.length <= max ? text : `${text.slice(0, max - 1)}…`,
    masked: masked.text !== raw,
  };
};

const notRemoved = (sql: SqlClient.SqlClient) => sql`NOT EXISTS (
  SELECT 1 FROM orchestration_v2_projection_runs r
  WHERE r.run_id = m.run_id AND r.status = 'rolled_back'
)`;
const WITHHELD = "[withheld: private]";

const threadTexts = (
  raw: {
    readonly title: string;
    readonly brief: string;
    readonly fromOwner: ReadonlyArray<string>;
    readonly report: string;
  },
  hiddenBy: HiddenBy | null,
) => {
  if (hiddenBy !== null)
    return {
      hiddenBy,
      title: WITHHELD,
      brief: WITHHELD,
      finalReport: WITHHELD,
      ownerMessages: [],
      secretsMasked: true,
    };
  const brief = reviewText(raw.brief, BRIEF_MAX_CHARS);
  const report = reviewText(raw.report, REPORT_MAX_CHARS);
  const fromOwner = raw.fromOwner
    .slice(-OWNER_MAX_MESSAGES)
    .map((text) => reviewText(text, OWNER_MAX_CHARS));
  return {
    hiddenBy,
    title: reviewText(raw.title, 200).text,
    brief: brief.text,
    finalReport: report.text,
    ownerMessages: fromOwner.map(({ text }) => text).filter((text) => text !== ""),
    secretsMasked: [brief, report, ...fromOwner].some(({ masked }) => masked),
  };
};

/** A short outside field (a name, label, model or URL): dropped when it holds a secret, else masked. */
export const reviewField = (raw: string | null | undefined, max = 200): string | null =>
  raw === null || raw === undefined || raw.trim() === "" || holdsSecret(raw)
    ? null
    : reviewText(raw, max).text;

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);
const parseJson = (raw: string | null): Record<string, unknown> => {
  if (raw === null) return {};
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return {};
  }
};

const EFFORT_IDS = ["effort", "variant", "reasoningEffort", "reasoning"];
const effortOf = (modelSelection: Record<string, unknown>): string | null => {
  const options = modelSelection.options;
  if (Array.isArray(options)) {
    for (const id of EFFORT_IDS) {
      const found = options.find((option) => asRecord(option).id === id);
      const value = asString(asRecord(found).value);
      if (value !== null) return value;
    }
    return null;
  }
  const record = asRecord(options);
  for (const id of EFFORT_IDS) {
    const value = asString(record[id]);
    if (value !== null) return value;
  }
  return null;
};

const pullRequestsOf = (payload: Record<string, unknown>): Array<DayReviewPullRequest> => {
  const links = payload.pullRequests;
  if (!Array.isArray(links)) return [];
  return links.flatMap((raw) => {
    const link = asRecord(raw);
    const url = asString(link.url);
    // A dismissed stack member stays only as a tombstone (see visibleThreadPullRequests).
    if (url === null || link.source === "stack-dismissed") return [];
    const snapshot = asRecord(link.snapshot);
    const state = asString(snapshot.state);
    const resolvedAt =
      state === "merged"
        ? asString(snapshot.mergedAt)
        : state === "closed"
          ? asString(snapshot.closedAt)
          : null;
    return [
      {
        url: reviewField(url, 300) ?? "(withheld)",
        number: typeof link.number === "number" ? link.number : null,
        state: state === "open" || state === "closed" || state === "merged" ? state : "unknown",
        watched: link.watch !== undefined && link.watch !== null,
        ...(resolvedAt === null ? {} : { resolvedAt }),
      },
    ];
  });
};

const chunked = <A>(items: ReadonlyArray<A>): Array<ReadonlyArray<A>> => {
  const out: Array<ReadonlyArray<A>> = [];
  for (let index = 0; index < items.length; index += IN_CHUNK) {
    out.push(items.slice(index, index + IN_CHUNK));
  }
  return out;
};

/** Runs a read once per id chunk and concatenates; a missing table reads as no rows. */
const readIn = <Row, Id, E = SqlError.SqlError>(
  ids: ReadonlyArray<Id>,
  query: (chunk: ReadonlyArray<Id>) => Effect.Effect<ReadonlyArray<Row>, E>,
) =>
  Effect.forEach(chunked(ids), (chunk) => query(chunk).pipe(Effect.orElseSucceed(() => [])), {
    concurrency: 1,
  }).pipe(Effect.map((pages) => pages.flat()));

export interface LocalCollectInput {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly maxThreads?: number;
}

interface ThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly payload_json: string;
  readonly created_at: string;
  readonly archived_at: string | null;
  readonly provider_instance_id: string | null;
}

/**
 * Every non-Bot thread on this machine that changed or ran in the window, read straight from the
 * projection tables. It only reads.
 */
export const collectLocalThreads = Effect.fn("DayReview.collectLocalThreads")(function* (
  sql: SqlClient.SqlClient,
  input: LocalCollectInput,
  privateThreads: PrivateThreads,
) {
  const { windowStart: since, windowEnd: until } = input;
  const limit = input.maxThreads ?? DAY_REVIEW_MAX_THREADS_PER_MACHINE;
  const candidates = yield* sql<{ readonly thread_id: string }>`
    SELECT t.thread_id FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL AND t.thread_id IN (
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE updated_at > ${since} AND updated_at <= ${until}
      UNION
      SELECT thread_id FROM orchestration_v2_projection_runs
      WHERE (completed_at > ${since} AND completed_at <= ${until})
         OR (requested_at > ${since} AND requested_at <= ${until})
    )
    ORDER BY t.updated_at DESC
    LIMIT ${limit}
  `;
  const ids = candidates.map((row) => row.thread_id);
  if (ids.length === 0) return [] as ReadonlyArray<DayReviewThread>;

  const threadRows = yield* readIn<ThreadRow, string>(
    ids,
    (chunk) => sql<ThreadRow>`
      SELECT thread_id, title, payload_json, created_at, archived_at, provider_instance_id
      FROM orchestration_v2_projection_threads WHERE ${sql.in("thread_id", chunk)}
    `,
  );
  const payloads = new Map(threadRows.map((row) => [row.thread_id, parseJson(row.payload_json)]));
  const isBot = (payload: Record<string, unknown>) =>
    payload.botConfig !== undefined &&
    payload.botConfig !== null &&
    (asString(asRecord(payload.lineage).parentThreadId) ?? null) === null;
  const reviewed = threadRows.filter((row) => !isBot(payloads.get(row.thread_id) ?? {}));
  const reviewedIds = reviewed.map((row) => row.thread_id);
  if (reviewedIds.length === 0) return [] as ReadonlyArray<DayReviewThread>;

  // Who started each worker: the Bot it is grouped under or descends from, or its open-work row.
  const routineThreads = new Set(
    (yield* readIn<{ readonly thread_id: string }, string>(
      reviewedIds,
      (chunk) => sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM nuko_routine_runs WHERE ${sql.in("thread_id", chunk)}
      `,
    )).map((row) => row.thread_id),
  );
  const openWorkBots = new Map(
    (yield* readIn<{ readonly thread_id: string; readonly bot_thread_id: string }, string>(
      reviewedIds,
      (chunk) => sql<{ readonly thread_id: string; readonly bot_thread_id: string }>`
        SELECT thread_id, bot_thread_id FROM nuko_open_work WHERE ${sql.in("thread_id", chunk)}
      `,
    )).map((row) => [row.thread_id, row.bot_thread_id]),
  );
  const launcherOf = (threadId: string, payload: Record<string, unknown>): string | null => {
    const lineage = asRecord(payload.lineage);
    return (
      asString(payload.groupedUnderThreadId) ??
      asString(asRecord(payload.linkOrigin).nukoBotThreadId) ??
      openWorkBots.get(threadId) ??
      (asString(lineage.relationshipToParent) === "subagent"
        ? asString(lineage.parentThreadId)
        : null)
    );
  };
  const launcherIds = [
    ...new Set(
      reviewed.flatMap((row) => {
        const id = launcherOf(row.thread_id, payloads.get(row.thread_id) ?? {});
        return id === null ? [] : [id];
      }),
    ),
  ];
  const botNames = new Map(
    (yield* readIn<
      { readonly thread_id: string; readonly title: string; readonly payload_json: string },
      string
    >(
      launcherIds,
      (chunk) => sql<{
        readonly thread_id: string;
        readonly title: string;
        readonly payload_json: string;
      }>`
        SELECT thread_id, title, payload_json FROM orchestration_v2_projection_threads
        WHERE ${sql.in("thread_id", chunk)}
      `,
    ))
      .filter((row) => isBot(parseJson(row.payload_json)))
      .map((row) => [row.thread_id, reviewField(row.title, 80) ?? "a Bot"]),
  );

  const runs = yield* readIn<
    {
      readonly thread_id: string;
      readonly run_id: string;
      readonly status: string;
      readonly completed_at: string | null;
      readonly first_requested_at: string;
      readonly model_selection_json: string | null;
    },
    string
  >(
    reviewedIds,
    (chunk) => sql`
      SELECT thread_id, run_id, status, completed_at, first_requested_at, model_selection_json FROM (
        SELECT thread_id, run_id, status, completed_at,
          json_extract(payload_json, '$.modelSelection') AS model_selection_json,
          MIN(COALESCE(json_extract(payload_json, '$.startedAt'), requested_at))
            OVER (PARTITION BY thread_id) AS first_requested_at,
          ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC) AS rn
        FROM orchestration_v2_projection_runs
        WHERE ${sql.in("thread_id", chunk)} AND status <> 'rolled_back'
      ) WHERE rn = 1
    `,
  );
  const latestRun = new Map(runs.map((run) => [run.thread_id, run]));

  const userRows = yield* readIn<
    { readonly thread_id: string; readonly payload_json: string; readonly rn_asc: number },
    string
  >(
    reviewedIds,
    (chunk) => sql`
      SELECT thread_id, payload_json, rn_asc FROM (
        SELECT thread_id, payload_json,
          ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at ASC, message_id ASC) AS rn_asc,
          ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at DESC, message_id DESC) AS rn_desc
        FROM orchestration_v2_projection_messages m
        WHERE ${sql.in("thread_id", chunk)} AND role = 'user' AND ${notRemoved(sql)}
      ) WHERE rn_asc = 1 OR rn_desc <= ${OWNER_MAX_MESSAGES * 2}
      ORDER BY thread_id, rn_asc
    `,
  );
  const saidIn = new Map<string, Array<SaidMessage | null>>();
  for (const chunk of chunked(reviewedIds)) {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly payload_json: string;
      readonly decided: number;
    }>`
      SELECT thread_id, payload_json, ${ownerMessageIsDecided(sql, "m")} AS decided
      FROM orchestration_v2_projection_messages m
      WHERE ${sql.in("thread_id", chunk)} AND role = 'user' AND ${notRemoved(sql)}
    `.pipe(Effect.option);
    if (Option.isNone(rows)) continue;
    for (const id of chunk) saidIn.set(id, []);
    for (const { thread_id, payload_json, decided } of rows.value)
      saidIn.get(thread_id)?.push(readMessage(payload_json, decided));
  }
  const userMessages = new Map<
    string,
    Array<{ message: OrchestrationV2ConversationMessage; first: boolean }>
  >();
  for (const row of userRows) {
    const message = Option.getOrUndefined(decodeMessage(row.payload_json));
    if (message === undefined) continue;
    const list = userMessages.get(row.thread_id) ?? [];
    list.push({ message, first: row.rn_asc === 1 });
    userMessages.set(row.thread_id, list);
  }

  // The final report is the latest run's answer, read the way the dream reads a Bot's replies.
  const answerRunIds = runs.map((run) => run.run_id);
  const assistantRows = yield* readIn<{ readonly payload_json: string }, string>(
    answerRunIds,
    (chunk) => sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_messages
      WHERE ${sql.in("run_id", chunk)} AND role = 'assistant'
      ORDER BY created_at ASC, message_id ASC
    `,
  );
  const assistants = assistantRows.flatMap((row) =>
    Option.toArray(decodeMessage(row.payload_json)),
  );
  const itemRows = yield* readIn<{ readonly payload_json: string }, string>(
    answerRunIds,
    (chunk) => sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM (
        SELECT payload_json, type,
          ROW_NUMBER() OVER (PARTITION BY run_id, type = 'assistant_message' ORDER BY ordinal DESC) AS rn
        FROM orchestration_v2_projection_turn_items
        WHERE ${sql.in("run_id", chunk)} AND ${sql.in("type", nukoAnswerTurnItemTypes)}
      ) WHERE type = 'assistant_message' OR rn = 1
    `,
  );
  const items = itemRows.flatMap((row) => Option.toArray(decodeTurnItem(row.payload_json)));

  return reviewed.map((row): DayReviewThread => {
    const payload = payloads.get(row.thread_id) ?? {};
    const run = latestRun.get(row.thread_id);
    // The selection the reviewed run executed on; the thread's own only when no run recorded one.
    const runSelection = parseJson(run?.model_selection_json ?? null);
    const modelSelection =
      Object.keys(runSelection).length > 0 ? runSelection : asRecord(payload.modelSelection);
    const instanceId = asString(modelSelection.instanceId) ?? row.provider_instance_id;
    const messages = userMessages.get(row.thread_id) ?? [];
    const briefMessage = messages.find((entry) => entry.first)?.message;
    const launcher = launcherOf(row.thread_id, payload);
    const fromOwner = messages
      .filter((entry) => !entry.first && nukoIsOwnerMessage(entry.message))
      .map((entry) => entry.message.text);
    const answer =
      run === undefined
        ? null
        : nukoRunAnswerText(
            RunId.make(run.run_id),
            assistants,
            items.filter((item) => item.runId === run.run_id),
          );
    const createdBy = asString(payload.createdBy);
    const creationSource = asString(payload.creationSource);
    const launchedBy: DayReviewThread["launchedBy"] = routineThreads.has(row.thread_id)
      ? "routine"
      : launcher !== null && botNames.has(launcher)
        ? "bot"
        : createdBy === "agent" && creationSource === "mcp"
          ? "bot"
          : createdBy === "user"
            ? "user"
            : "unknown";
    const texts = threadTexts(
      {
        title: row.title,
        brief: briefMessage?.text ?? "",
        fromOwner,
        report: answer ?? "",
      },
      privateThreads.hiddenBy({
        createdAt: Date.parse(row.created_at),
        said: saidIn.get(row.thread_id) ?? null,
        texts: [row.title, answer ?? ""],
      }),
    );
    return {
      machine: input.machine,
      environmentId: input.environmentId,
      threadId: row.thread_id,
      ...texts,
      isBot: false,
      launchedBy,
      launcherBotThreadId: launcher !== null && botNames.has(launcher) ? launcher : null,
      launcherBotName: launcher === null ? null : (botNames.get(launcher) ?? null),
      instanceId,
      provider: reviewField(instanceId, 80),
      model: reviewField(asString(modelSelection.model), 120),
      effort: reviewField(effortOf(modelSelection), 40),
      startedAt: run?.first_requested_at ?? null,
      endedAt: run?.completed_at ?? null,
      runStatus: run?.status ?? null,
      settled: asString(payload.settledOverride) === "settled",
      archived: row.archived_at !== null,
      pullRequests: pullRequestsOf(payload),
      isCodexReview:
        (instanceId ?? "").toLowerCase().includes("codex") &&
        ((briefMessage?.text ?? "").startsWith(REVIEW_PREFIX) || /review/iu.test(row.title)),
    };
  });
});

/**
 * Routine and heartbeat runs on this machine that started or settled in the window, and those
 * still outstanding at review time however long ago they started.
 */
const collectRoutineRuns = (
  sql: SqlClient.SqlClient,
  window: { readonly windowStart: string; readonly windowEnd: string },
) =>
  sql<{
    readonly task_id: string;
    readonly thread_id: string | null;
    readonly state: string;
    readonly result_kind: string | null;
    readonly skip_reason: string | null;
    readonly started_at: string;
    readonly kind: string | null;
    readonly title: string | null;
  }>`
    SELECT r.task_id, r.thread_id, r.state, r.result_kind, r.skip_reason, r.started_at,
      o.kind, t.title
    FROM nuko_routine_runs r
    INNER JOIN nuko_routines o ON o.task_id = r.task_id
    LEFT JOIN scheduled_tasks t ON t.task_id = r.task_id
    WHERE (r.started_at > ${window.windowStart} AND r.started_at <= ${window.windowEnd})
       OR (r.settled_at > ${window.windowStart} AND r.settled_at <= ${window.windowEnd})
       OR (r.state IN ('launching', 'running') AND r.started_at <= ${window.windowEnd})
    ORDER BY r.started_at ASC
  `.pipe(
    Effect.map((rows) =>
      rows.map((row): DayReviewRoutineRun => ({
        taskId: row.task_id,
        title: reviewText(row.title ?? row.task_id, 120).text,
        kind: row.kind ?? "routine",
        state: row.state,
        resultKind: row.result_kind,
        skipReason: row.skip_reason === null ? null : reviewText(row.skip_reason, 200).text,
        startedAt: row.started_at,
        threadId: row.thread_id,
      })),
    ),
    Effect.orElseSucceed(() => [] as ReadonlyArray<DayReviewRoutineRun>),
  );

const ENDED = new Set(["completed", "failed", "interrupted", "cancelled"]);

/**
 * Worker boxes still running after the thread that made them ended. A paused box keeps its `ready`
 * row, so only instabox's live list (`runningBoxes`, box ids) says a box runs; without it nothing
 * is reported.
 */
const collectLeftoverBoxes = (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<DayReviewThread>,
  runningBoxes: ReadonlySet<string> | null,
) => {
  if (runningBoxes === null) {
    return Effect.succeed({
      check: {
        source: "whether boxes are running",
        checked: false,
        reason: "instabox's box list could not be read",
      } satisfies DayReviewLeftoverCheck,
      leftovers: [] as Array<DayReviewLeftover>,
    });
  }
  const ended = new Set(
    threads.filter((thread) => ENDED.has(thread.runStatus ?? "")).map((thread) => thread.threadId),
  );
  return sql<{
    readonly box_id: string | null;
    readonly box_name: string;
    readonly caller_thread_id: string;
    readonly thread_id: string | null;
  }>`
    SELECT box_id, box_name, caller_thread_id, thread_id FROM nuko_boxes WHERE state = 'ready'
  `.pipe(
    Effect.map((rows) => {
      const running = rows.filter((row) => row.box_id !== null && runningBoxes.has(row.box_id));
      // Work started on the box runs in a thread there, which this machine cannot see end.
      const unseen = running.filter((row) => row.thread_id !== null && !ended.has(row.thread_id));
      return {
        check: (unseen.length === 0
          ? { source: "instabox boxes", checked: true }
          : {
              source: "instabox boxes",
              checked: false,
              reason: `${unseen.length} running box(es) hold work in a thread on the box itself`,
            }) satisfies DayReviewLeftoverCheck,
        leftovers: running.flatMap((row): Array<DayReviewLeftover> => {
          const owner =
            row.thread_id !== null
              ? ended.has(row.thread_id)
                ? row.thread_id
                : undefined
              : ended.has(row.caller_thread_id)
                ? row.caller_thread_id
                : undefined;
          return owner === undefined
            ? []
            : [
                {
                  source: "instabox box",
                  threadId: owner,
                  detail: reviewText(row.box_name, 80).text,
                },
              ];
        }),
      };
    }),
    Effect.orElseSucceed(() => ({
      check: {
        source: "instabox boxes",
        checked: false,
        reason: "the box table could not be read",
      } satisfies DayReviewLeftoverCheck,
      leftovers: [] as Array<DayReviewLeftover>,
    })),
  );
};

/** What the running server can see of resources a worker left behind, by thread. */
export type LeftoverProbe = (endedThreadIds: ReadonlyArray<string>) => Effect.Effect<{
  readonly leftovers: ReadonlyArray<DayReviewLeftover>;
  readonly checks: ReadonlyArray<DayReviewLeftoverCheck>;
}>;

/** This machine's part of the review: threads, routine runs and leftovers, read-only. */
export const collectLocalMachine = Effect.fn("DayReview.collectLocalMachine")(function* (
  sql: SqlClient.SqlClient,
  input: LocalCollectInput & {
    readonly probeLeftovers?: LeftoverProbe | undefined;
    readonly runningBoxes?: ReadonlySet<string> | null | undefined;
  },
  privateThreads: PrivateThreads,
) {
  const threads = yield* collectLocalThreads(sql, input, privateThreads);
  const routineRuns = yield* collectRoutineRuns(sql, input);
  const boxes = yield* collectLeftoverBoxes(sql, threads, input.runningBoxes ?? null);
  const endedIds = threads
    .filter((thread) => ENDED.has(thread.runStatus ?? ""))
    .map((thread) => thread.threadId);
  const probed =
    input.probeLeftovers === undefined
      ? {
          leftovers: [],
          checks: ["simulators and emulators", "preview tabs", "dev servers"].map((source) => ({
            source,
            checked: false,
            reason: "only the running server can see it",
          })),
        }
      : yield* input.probeLeftovers(endedIds);
  return {
    machine: input.machine,
    environmentId: input.environmentId,
    reachable: true,
    error: null,
    threads,
    routineRuns,
    leftovers: [...boxes.leftovers, ...probed.leftovers],
    leftoverChecks: [boxes.check, ...probed.checks],
  } satisfies DayReviewMachine;
});

/** Any failure a linked read can end in; only its message is kept. */
export interface LinkedReadError {
  readonly message: string;
}

/** The peer client calls the review needs, so tests and the dry run can supply their own. */
export interface LinkedReader {
  readonly links: Effect.Effect<
    ReadonlyArray<{
      readonly environmentId: string;
      readonly label: string;
      readonly status: "reachable" | "unreachable" | "expired";
    }>,
    LinkedReadError
  >;
  readonly listThreads: (
    environmentId: string,
    cursor: number,
    archived?: boolean,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, LinkedReadError>;
  readonly readThread: (
    environmentId: string,
    threadId: string,
    from: "start" | "end",
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, LinkedReadError>;
  readonly readChat: (
    environmentId: string,
    threadId: string,
    beforePosition: number | undefined,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, LinkedReadError>;
}

type LinkedItem = OrchestratorMcpThreadReadResult["items"][number];

// A linked read carries no attestation fields: a person's own web or mobile message
// that no thread sent stands in for the owner's.
const isOwnersOwn = (entry: LinkedItem) =>
  entry.createdBy === "user" &&
  (entry.creationSource === "web" || entry.creationSource === "mobile") &&
  entry.senderThreadId === undefined;

const saidIn = (items: ReadonlyArray<LinkedItem>) =>
  items
    .filter(({ type }) => type === "user_message")
    .map((entry): SaidMessage => ({
      id: entry.messageId ?? entry.itemId,
      text: entry.text ?? "",
      at: Date.parse(entry.updatedAt),
      byOwner: isOwnersOwn(entry),
      keptOut: botDecidesOffTheRecord() && isOwnersOwn(entry) && entry.nukoOffTheRecord !== false,
      fromAgent: entry.createdBy === "agent" || entry.senderThreadId !== undefined,
    }));

const readLinked = (
  start: OrchestratorMcpThreadReadResult | undefined,
  end: OrchestratorMcpThreadReadResult | undefined,
) => {
  const startItems = start?.items ?? [];
  const first = new Set(startItems.map(({ itemId }) => itemId));
  const items = [...startItems, ...(end?.items ?? [])];
  return {
    whole:
      end !== undefined &&
      !end.hasMore &&
      (end.items.length === 0 ||
        end.earlierPosition === null ||
        end.items.some(({ itemId }) => first.has(itemId))) &&
      !items.some(({ textTruncated }) => textTruncated),
    said: saidIn(items),
    texts: items.filter(({ type }) => type !== "user_message").map(({ text }) => text ?? ""),
  };
};

const failureText = (cause: LinkedReadError): string =>
  reviewText(cause.message || "no answer", 160).text;

const linkedNotChecked: ReadonlyArray<DayReviewLeftoverCheck> = [
  "simulators and emulators",
  "preview tabs",
  "dev servers",
  "instabox boxes",
  "routine runs",
].map((source) => ({
  source,
  checked: false,
  reason: "a linked machine's server state is not readable from here",
}));

/** One linked machine's threads in the window through its T3 thread list and read tools. */
export const collectLinkedMachine = Effect.fn("DayReview.collectLinkedMachine")(function* (
  reader: LinkedReader,
  link: { readonly environmentId: string; readonly label: string },
  window: { readonly windowStart: string; readonly windowEnd: string },
  deadlineMs: number,
  detailSlots: Semaphore.Semaphore,
  privateHere: PrivateThreads,
) {
  const sinceMs = Date.parse(window.windowStart);
  const untilMs = Date.parse(window.windowEnd);
  const unreachable = (error: string): DayReviewMachine => ({
    machine: link.label,
    environmentId: link.environmentId,
    reachable: false,
    error,
    threads: [],
    routineRuns: [],
    leftovers: [],
    leftoverChecks: [],
  });
  const listed: Array<OrchestratorMcpThreadListResult["threads"][number]> = [];
  const gaps: Array<DayReviewLeftoverCheck> = [];
  const gap = (source: string, reason: string, deadlineReached?: true) =>
    void gaps.push({ source, checked: false, reason, deadlineReached });
  const capReached = "the linked collection cap was reached";
  const withinBudget = <A, E>(read: Effect.Effect<A, E>) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        deadlineMs <= now ? Effect.succeedNone : read.pipe(Effect.timeoutOption(deadlineMs - now)),
      ),
    );
  let cursor: number | null = 0;
  let listedSince = Infinity;
  const saidSinceMs = sinceMs - LOOKBACK_MS;
  for (let page = 0; page < LINKED_LIST_PAGES && cursor !== null; page += 1) {
    const pageResult: Option.Option<
      Result.Result<OrchestratorMcpThreadListResult, LinkedReadError>
    > = yield* withinBudget(reader.listThreads(link.environmentId, cursor).pipe(Effect.result));
    if (Option.isNone(pageResult)) {
      if (page === 0) {
        return {
          ...unreachable(capReached),
          reachable: true,
          error: null,
          leftoverChecks: [
            { source: "threads", checked: false, reason: capReached, deadlineReached: true },
          ],
        } satisfies DayReviewMachine;
      }
      gap("older threads", capReached, true);
      cursor = null;
      break;
    }
    const result: Result.Result<OrchestratorMcpThreadListResult, LinkedReadError> =
      pageResult.value;
    if (result._tag === "Failure") {
      if (page === 0) return unreachable(failureText(result.failure));
      gap("older threads", `a thread list page failed: ${failureText(result.failure)}`);
      cursor = null;
      break;
    }
    listed.push(...result.success.threads);
    const oldest = Math.min(...result.success.threads.map((item) => Date.parse(item.updatedAt)));
    cursor = oldest > saidSinceMs ? result.success.nextCursor : null;
    listedSince = cursor === null ? -Infinity : oldest;
  }
  if (cursor !== null && listedSince > sinceMs)
    gap("older threads", `only the newest ${LINKED_LIST_PAGES} pages of threads were listed`);
  const inWindow = listed.filter((item) => {
    const updated = Date.parse(item.updatedAt);
    return item.nukoBot !== true && updated > sinceMs && updated <= untilMs;
  });
  if (inWindow.length > LINKED_DETAIL_READS)
    gap(
      "thread briefs and reports",
      `only the newest ${LINKED_DETAIL_READS} of ${inWindow.length} threads were read in full`,
    );
  let cappedReads = 0;
  let failedReads = 0;
  let unknownPrs = 0;
  const readDetail = (threadId: string, from: "start" | "end") =>
    withinBudget(reader.readThread(link.environmentId, threadId, from).pipe(Effect.option)).pipe(
      Effect.map((result) => {
        if (Option.isNone(result)) cappedReads += 1;
        else if (Option.isNone(result.value)) failedReads += 1;
        return Option.flatten(result);
      }),
    );
  const details = yield* Effect.forEach(
    inWindow.slice(0, DAY_REVIEW_MAX_THREADS_PER_MACHINE),
    (item, index) =>
      Effect.gen(function* () {
        const [start, end] =
          index < LINKED_DETAIL_READS
            ? yield* detailSlots.withPermit(
                Effect.all([readDetail(item.threadId, "start"), readDetail(item.threadId, "end")], {
                  concurrency: 2,
                }),
              )
            : [Option.none(), Option.none()];
        const [first, last] = [Option.getOrUndefined(start), Option.getOrUndefined(end)];
        return { item, start: first, end: last, read: readLinked(first, last) };
      }),
    { concurrency: 4 },
  );
  const readBotChat = Effect.fnUntraced(function* (threadId: string) {
    const items: Array<LinkedItem> = [];
    const turnEnds = new Map<string | null, number>();
    let before: number | undefined;
    while (true) {
      const read: Option.Option<OrchestratorMcpThreadReadResult> = yield* withinBudget(
        detailSlots.withPermit(
          reader.readChat(link.environmentId, threadId, before).pipe(Effect.option),
        ),
      ).pipe(Effect.map(Option.flatten));
      if (Option.isNone(read)) return null;
      const { hasMore, earlierPosition } = read.value;
      if (before === undefined && hasMore) return null;
      const recent = read.value.items.filter(
        ({ updatedAt }) => Date.parse(updatedAt) > saidSinceMs,
      );
      if (recent.some((entry) => isOwnersOwn(entry) && entry.textTruncated)) return null;
      items.push(...recent);
      for (const run of read.value.recentRuns.toSorted((a, b) => b.ordinal - a.ordinal)) {
        const ended = run.completedAt === null ? Infinity : Date.parse(run.completedAt);
        const end = Math.max(turnEnds.get(run.runId) ?? 0, ended);
        for (const runId of [run.runId, run.nukoContinuesRunId ?? run.runId])
          turnEnds.set(runId, Math.max(turnEnds.get(runId) ?? 0, end));
      }
      if (earlierPosition == null || recent.length < read.value.items.length) {
        const byRun = Map.groupBy(items, ({ runId }) => runId);
        return items.flatMap((entry) =>
          saidIn([entry]).map((said) => ({
            ...said,
            turnEnd: Math.max(
              turnEnds.get(entry.runId) ?? 0,
              ...(entry.runId === null ? [entry] : (byRun.get(entry.runId) ?? [])).map(
                ({ updatedAt }) => Date.parse(updatedAt),
              ),
            ),
          })),
        );
      }
      if (before !== undefined && earlierPosition >= before) return null;
      before = earlierPosition;
    }
  });
  let archivedSince = Infinity;
  let archiveCursor: number | null = 0;
  for (let page = 0; page < LINKED_LIST_PAGES && archiveCursor !== null; page += 1) {
    const read: Option.Option<OrchestratorMcpThreadListResult> = yield* withinBudget(
      reader.listThreads(link.environmentId, archiveCursor, true).pipe(Effect.option),
    ).pipe(Effect.map(Option.flatten));
    if (Option.isNone(read)) break;
    listed.push(...read.value.threads);
    const oldest = Math.min(...read.value.threads.map((item) => Date.parse(item.updatedAt)));
    archiveCursor = oldest > saidSinceMs ? read.value.nextCursor : null;
    archivedSince = archiveCursor === null ? -Infinity : oldest;
  }
  const chats = yield* Effect.forEach(
    listed.filter(
      ({ nukoBot, updatedAt }) => nukoBot === true && Date.parse(updatedAt) > saidSinceMs,
    ),
    ({ threadId }) => readBotChat(threadId),
    { concurrency: 4 },
  );
  const chatsReadSince = chats.includes(null) ? Infinity : Math.max(listedSince, archivedSince);
  if (chatsReadSince > -Infinity)
    gap("Bot chats", "not all could be read, so threads that may quote one were left out");
  const privateThreads = privateHere.onLinkedMachine(
    [...details.flatMap(({ read }) => read.said), ...chats.flatMap((said) => said ?? [])],
    chatsReadSince,
  );
  const threads = details.map(({ item, start, end, read }) => {
    const firstUser = start?.items.find(
      (entry) => entry.type === "user_message" || entry.createdBy === "user",
    );
    const endItems = end?.items ?? [];
    const lastAnswer = endItems.findLast((entry) => entry.type === "assistant_message");
    const fromOwner = endItems
      .filter((entry) => isOwnersOwn(entry) && entry.itemId !== firstUser?.itemId)
      .map((entry) => entry.text ?? "");
    const runs = end?.recentRuns ?? [];
    const latest = runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const earliest = runs.toSorted((left, right) => left.ordinal - right.ordinal)[0];
    const openPrs = (item.pullRequests ?? []).map((pr): DayReviewPullRequest => ({
      url: reviewField(pr.url, 300) ?? "(withheld)",
      number: pr.number,
      state: pr.state === null ? "unknown" : pr.state,
      watched: pr.watching,
    }));
    // The list shows open pull requests only; the rest are counted with an unknown state.
    const otherCount = Math.max(0, (item.pullRequestCount ?? openPrs.length) - openPrs.length);
    unknownPrs += otherCount;
    const launchedByBot =
      item.delegatedFrom !== undefined ||
      (item.createdBy === "agent" && item.creationSource === "mcp");
    const texts = threadTexts(
      {
        title: item.title,
        brief: firstUser?.text ?? "",
        fromOwner,
        report: lastAnswer?.text ?? "",
      },
      privateThreads.hiddenBy({
        createdAt: Date.parse(item.createdAt),
        said: read.whole ? read.said : null,
        texts: [item.title, ...read.texts],
      }),
    );
    return {
      machine: link.label,
      environmentId: link.environmentId,
      threadId: item.threadId,
      ...texts,
      isBot: false,
      launchedBy: launchedByBot ? "bot" : item.createdBy === "user" ? "user" : "unknown",
      launcherBotThreadId: null,
      launcherBotName: null,
      instanceId: item.providerInstanceId,
      provider: reviewField(item.providerInstanceId, 80),
      model: reviewField(item.model, 120),
      effort: null,
      startedAt: earliest?.startedAt ?? earliest?.requestedAt ?? item.createdAt,
      endedAt: latest?.completedAt ?? null,
      // A thread still waiting on background work has not finished, whatever its last run says.
      runStatus:
        item.status === "waiting"
          ? "waiting"
          : (latest?.status ?? (item.status === "idle" ? "completed" : item.status)),
      settled: item.settledAt !== null,
      archived: false,
      pullRequests: [
        ...openPrs,
        ...Array.from({ length: otherCount }, (): DayReviewPullRequest => ({
          url: "(not open)",
          number: null,
          state: "unknown",
          watched: false,
        })),
      ],
      isCodexReview:
        item.providerInstanceId.toLowerCase().includes("codex") &&
        ((firstUser?.text ?? "").startsWith(REVIEW_PREFIX) || /review/iu.test(item.title)),
    } satisfies DayReviewThread;
  });
  if (cappedReads > 0)
    gap("thread details", `${cappedReads} of the thread reads hit the linked collection cap`, true);
  if (failedReads > 0) gap("thread details", `${failedReads} thread reads failed`);
  if (unknownPrs > 0)
    gap(
      "merged or closed pull requests",
      `the linked list shows only open ones; ${unknownPrs} others are unknown`,
    );
  if (threads.length > 0) gap("worker effort", "the linked thread list has no effort");
  return {
    machine: link.label,
    environmentId: link.environmentId,
    reachable: true,
    error: null,
    threads,
    routineRuns: [],
    leftovers: [],
    leftoverChecks: [...linkedNotChecked, ...gaps],
  } satisfies DayReviewMachine;
});
