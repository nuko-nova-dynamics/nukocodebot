// oxlint-disable-next-line effecttsgo/node-builtin-import -- Names a worker's attempt file as scripts/nuko/catch-up.ts does.
import * as NodeCrypto from "node:crypto";
import { nukoBotRoster } from "./botRoster.ts";
import {
  CommandId,
  MessageId,
  OrchestratorMcpFailure,
  ThreadId,
  nukoChief,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { chiefLinkHealth, checkLinkHealth, NukoLinkHealth } from "./linkHealth.ts";
import { NUKO_MAINTENANCE_MESSAGE_PREFIX } from "./notifications/messagedKind.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";
import { previousHeartbeatStart } from "./routines/routineStore.ts";
import { ownerWords } from "./owner.ts";

const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/));
const Result = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/)),
  threadId: Schema.optional(ThreadId),
  botPaths: Schema.optional(Schema.Array(Schema.String)),
  night: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  /** The catch-up cycle, such as 2026-12-02T01. Absent from updates and older catch-ups. */
  cycle: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}$/))),
  at: Schema.String,
  status: Schema.Literals(["ok", "failed", "skipped"]),
  step: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  logPath: Schema.String,
  commit: Schema.NullOr(Sha),
  upstream: Schema.Struct({ main: Schema.NullOr(Sha) }),
});
const Failure = Schema.Struct({
  ...Result.fields,
  kind: Schema.Literals(["catch-up", "update"]),
});

const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Result));
const decodeFailure = Schema.decodeUnknownEffect(Schema.fromJsonString(Failure));

const readStatus = Effect.fn("NukoMaintenance.readStatus")(function* <A>(
  decode: (text: string) => Effect.Effect<A, Schema.SchemaError>,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed(() => null),
  );
});

export type NukoMaintenanceResult = typeof Result.Type;

/**
 * The nightly catch-up cycle a local time falls in, as scripts/nuko/maintenance.ts names it. A
 * record from before cycles ran once a night; one from six-hour cycles names its hour.
 */
const catchUpCycle = (date: DateTime.Zoned) => `${DateTime.formatIsoDate(date)}T01`;
const cycleOf = (result: NukoMaintenanceResult) => result.cycle ?? `${result.night}T00`;

/** Names one failure notice: a catch-up per cycle, anything else per night. */
const noticeKey = (result: NukoMaintenanceResult) => result.cycle ?? result.night;

/** The last catch-up and update results; null for a job that has none yet. */
export const readMaintenanceResults = Effect.fn("NukoMaintenance.readResults")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return {
    catchUp: yield* readStatus(decodeResult, path.join(baseDir, "catch-up", "last.json")),
    update: yield* readStatus(decodeResult, path.join(baseDir, "update", "last.json")),
  };
});

/**
 * A failure stays in its job's last result until the job next runs. It is news only when it was
 * not sent to the chief yet and the previous heartbeat started before it was recorded.
 * `at` is when the job started, so the result file's write time says when it failed.
 */
const maintenanceFailureIsNew = Effect.fn("NukoMaintenance.failureIsNew")(function* (
  kind: "catch-up" | "update",
  result: NukoMaintenanceResult,
  previousHeartbeatAt: string | null,
) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const queue = path.join(baseDir, "maintenance-failures");
  // The markers deliverMaintenanceFailures leaves once the chief was told; the second is older.
  const sent =
    (yield* fs.exists(path.join(queue, `sent-${noticeKey(result)}-${kind}`))) ||
    (result.cycle === undefined && (yield* fs.exists(path.join(queue, `sent-${result.night}`))));
  if (sent) return false;
  if (previousHeartbeatAt === null) return true;
  const written = yield* fs.stat(path.join(baseDir, kind, "last.json")).pipe(
    Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? Number.NaN),
    Effect.orElseSucceed(() => Number.NaN),
  );
  const recordedAt = Number.isNaN(written)
    ? Date.parse(result.at)
    : Math.max(written, Date.parse(result.at));
  // A time that does not parse counts as new.
  return !(recordedAt <= Date.parse(previousHeartbeatAt));
});

/**
 * The last results as a heartbeat sees them: a failure that is not new is left out (undefined),
 * and the catch-up routine run that reported it is in `hiddenRuns`.
 */
export const heartbeatMaintenanceResults = Effect.fn("NukoMaintenance.heartbeatResults")(function* (
  previousHeartbeatAt: string | null,
) {
  const results = yield* readMaintenanceResults();
  const hiddenRuns = new Set<string>();
  const seen = Effect.fnUntraced(function* (
    kind: "catch-up" | "update",
    result: NukoMaintenanceResult | null,
  ) {
    if (result?.status !== "failed") return result;
    const isNew = yield* maintenanceFailureIsNew(kind, result, previousHeartbeatAt).pipe(
      Effect.orElseSucceed(() => true),
    );
    if (isNew) return result;
    if (result.threadId !== undefined) hiddenRuns.add(result.threadId);
    return undefined;
  });
  return {
    catchUp: yield* seen("catch-up", results.catchUp),
    update: yield* seen("update", results.update),
    hiddenRuns,
  };
});

/**
 * For a heartbeat run, its Bot's maintenance results by the snapshot's rule, judged against the
 * heartbeat before this run; undefined for every other caller, who sees all of them.
 */
export const heartbeatMaintenanceView = Effect.gen(function* () {
  const services = yield* Effect.all({
    sql: Effect.serviceOption(SqlClient.SqlClient),
    config: Effect.serviceOption(ServerConfig.ServerConfig),
    fs: Effect.serviceOption(FileSystem.FileSystem),
    path: Effect.serviceOption(Path.Path),
  });
  return (thread: McpInvocationContext.McpThreadCaller | undefined) => {
    const { sql, config, fs, path } = services;
    if (
      thread?.heartbeatOf === undefined ||
      thread.bot === true ||
      thread.subagent === true ||
      Option.isNone(sql) ||
      Option.isNone(config) ||
      Option.isNone(fs) ||
      Option.isNone(path)
    ) {
      return Effect.undefined;
    }
    return previousHeartbeatStart(sql.value, thread.threadId).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap(heartbeatMaintenanceResults),
      Effect.provideService(ServerConfig.ServerConfig, config.value),
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
    );
  };
});

export interface PendingCatchUpRoutineFailure {
  readonly kind: "pending";
  readonly result: NukoMaintenanceResult;
  readonly notice: (NukoMaintenanceResult & { readonly kind: "catch-up" }) | null;
  readonly log: { readonly path: string; readonly text: string } | null;
}

export type CatchUpRoutineFailurePreparation =
  | { readonly kind: "already-recorded" }
  | PendingCatchUpRoutineFailure;

export const prepareCatchUpRoutineFailure = Effect.fn(
  "NukoMaintenance.prepareCatchUpRoutineFailure",
)(function* (threadId: ThreadId, startedAt: string, reason: string, restarted = false) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const at = DateTime.formatIso(yield* DateTime.now);
  const started = DateTime.makeZonedUnsafe(startedAt, { timeZone: DateTime.zoneMakeLocal() });
  const night = DateTime.formatIsoDate(started);
  const cycle = catchUpCycle(started);
  const directory = path.join(config.baseDir, "catch-up");
  const last = path.join(directory, "last.json");
  const prior = yield* readStatus(decodeResult, last);
  if (
    prior &&
    // Six-hour cycle keys from the day nightly cycles began sort after that day's nightly key.
    (cycleOf(prior).slice(0, 10) > cycle.slice(0, 10) ||
      (cycleOf(prior) === cycle && prior.status !== "skipped"))
  )
    return { kind: "already-recorded" as const };

  // The worker's own attempt record, which another routine run cannot overwrite; attempt.json
  // is the latest of any run's.
  const workerAttempt = path.join(
    directory,
    "attempts",
    `${NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32)}.json`,
  );
  const attempt =
    (yield* readStatus(decodeResult, workerAttempt)) ??
    (yield* readStatus(decodeResult, path.join(directory, "attempt.json")));
  const id = yield* random.uuidV4();
  const detail = attempt?.threadId === threadId && cycleOf(attempt) === cycle ? attempt : null;
  const skipped = restarted && detail?.status === "skipped";
  const logPath = detail?.logPath ?? path.join(directory, `routine-${id}.log`);
  const result = {
    id,
    night,
    cycle,
    at,
    threadId,
    status: skipped ? ("skipped" as const) : ("failed" as const),
    step: detail?.step ?? "Run the catch-up routine",
    reason: skipped
      ? `The server restarted or stopped the catch-up agent while it waited: ${detail.reason ?? "its last step skipped"}`
      : // A skip is never why a run failed, so its reason does not stand in for the run's.
        detail?.status === "skipped"
        ? reason
        : (detail?.reason ?? reason),
    logPath,
    commit: detail?.commit ?? null,
    upstream: detail?.upstream ?? { main: null },
  };
  return {
    kind: "pending" as const,
    result,
    notice: skipped ? null : { ...result, kind: "catch-up" as const },
    log: detail === null ? { path: logPath, text: reason } : null,
  };
});

/**
 * Records the catch-up routine run's end as the cycle's failure. `restarted` says a server restart
 * or a cancel ended the run: when its agent's latest attempt only skipped (a held lock, a busy
 * thread), the cycle is recorded as skipped instead, so the agent, or the timer's next run, goes on
 * with the prepared worktree.
 */
export const recordCatchUpRoutineFailure = Effect.fn("NukoMaintenance.catchUpRoutineFailure")(
  function* (threadId: ThreadId, startedAt: string, reason: string, restarted = false) {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const prepared = yield* prepareCatchUpRoutineFailure(threadId, startedAt, reason, restarted);
    if (prepared.kind === "already-recorded") return;
    const directory = path.join(config.baseDir, "catch-up");
    const queue = path.join(config.baseDir, "maintenance-failures");
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.makeDirectory(queue, { recursive: true, mode: 0o700 });
    if (prepared.log !== null) {
      yield* fs.writeFileString(prepared.log.path, prepared.log.text, { mode: 0o600 });
    }
    const write = (folder: string, file: string, value: unknown) =>
      fs
        .writeFileString(path.join(folder, prepared.result.id), JSON.stringify(value) + "\n", {
          mode: 0o600,
        })
        .pipe(Effect.andThen(fs.rename(path.join(folder, prepared.result.id), file)));
    if (prepared.notice !== null) {
      yield* write(queue, path.join(queue, `${prepared.result.id}.json`), prepared.notice);
    }
    yield* write(directory, path.join(directory, "last.json"), prepared.result);
  },
);

export const ensureMaintenanceFailureOutboxTable = Effect.fn(
  "NukoMaintenance.ensureFailureOutboxTable",
)(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_maintenance_failure_outbox (
      occurrence_id TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      notice_json TEXT,
      log_json TEXT
    )
  `;
});

export const enqueueMaintenanceFailureOutbox = (
  sql: SqlClient.SqlClient,
  occurrenceId: string,
  prepared: PendingCatchUpRoutineFailure,
) =>
  sql`
    INSERT INTO nuko_maintenance_failure_outbox (
      occurrence_id, result_json, notice_json, log_json
    ) VALUES (
      ${occurrenceId}, ${JSON.stringify(prepared.result)},
      ${prepared.notice === null ? null : JSON.stringify(prepared.notice)},
      ${prepared.log === null ? null : JSON.stringify(prepared.log)}
    )
    ON CONFLICT (occurrence_id) DO NOTHING
  `.pipe(Effect.asVoid);

const OutboxLog = Schema.Struct({ path: Schema.String, text: Schema.String });
const decodeOutboxLog = Schema.decodeUnknownEffect(Schema.fromJsonString(OutboxLog));

export const flushMaintenanceFailureOutbox = Effect.fn("NukoMaintenance.flushFailureOutbox")(
  function* (sql: SqlClient.SqlClient, occurrenceId?: string) {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* ensureMaintenanceFailureOutboxTable(sql);
    const rows =
      occurrenceId === undefined
        ? yield* sql<{
            readonly occurrence_id: string;
            readonly result_json: string;
            readonly notice_json: string | null;
            readonly log_json: string | null;
          }>`SELECT occurrence_id, result_json, notice_json, log_json
            FROM nuko_maintenance_failure_outbox ORDER BY rowid`
        : yield* sql<{
            readonly occurrence_id: string;
            readonly result_json: string;
            readonly notice_json: string | null;
            readonly log_json: string | null;
          }>`SELECT occurrence_id, result_json, notice_json, log_json
            FROM nuko_maintenance_failure_outbox WHERE occurrence_id = ${occurrenceId}`;
    for (const row of rows) {
      yield* Effect.gen(function* () {
        const result = yield* decodeResult(row.result_json);
        const notice = row.notice_json === null ? null : yield* decodeFailure(row.notice_json);
        const log = row.log_json === null ? null : yield* decodeOutboxLog(row.log_json);
        const directory = path.join(baseDir, "catch-up");
        const queue = path.join(baseDir, "maintenance-failures");
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        if (log !== null) {
          yield* fs.writeFileString(log.path, log.text, { mode: 0o600 });
        }
        const write = (folder: string, file: string, value: unknown) =>
          fs
            .writeFileString(path.join(folder, result.id), JSON.stringify(value) + "\n", {
              mode: 0o600,
            })
            .pipe(Effect.andThen(fs.rename(path.join(folder, result.id), file)));
        yield* write(directory, path.join(directory, "last.json"), result);
        if (notice !== null) {
          yield* fs.makeDirectory(queue, { recursive: true, mode: 0o700 });
          yield* write(queue, path.join(queue, `${result.id}.json`), notice);
        }
        yield* sql`
        DELETE FROM nuko_maintenance_failure_outbox WHERE occurrence_id = ${row.occurrence_id}
      `;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not deliver a queued Nuko catch-up failure.", {
            occurrenceId: row.occurrence_id,
            cause,
          }).pipe(Effect.asVoid),
        ),
      );
    }
  },
);

const Status = Tool.make("t3_bot_nuko_status", {
  description:
    "Read the last Nuko catch-up and service update, including failed steps and upstream commits. The chief also gets each linked machine: reachable or not, and when its link expires.",
  success: Schema.Struct({
    // Left out for a heartbeat run when the failure is not new to it.
    catchUp: Schema.optional(Schema.NullOr(Result)),
    update: Schema.optional(Schema.NullOr(Result)),
    links: Schema.optional(Schema.Array(NukoLinkHealth)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBotsExceptHeartbeats);

export const NukoMaintenanceToolkit = Toolkit.make(Status);

export const nukoMaintenanceHandlers = McpToolAccess.toLayer(
  NukoMaintenanceToolkit,
  Effect.map(heartbeatMaintenanceView, (seenByHeartbeat) => ({
    t3_bot_nuko_status: McpToolAccess.readsAsCaller(() =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const bots = yield* BotService.BotService;
        // A heartbeat run reads for the Bot that owns it.
        const botThreadId = thread?.bot === true ? thread.threadId : thread?.heartbeatOf;
        if (
          botThreadId === undefined ||
          thread?.subagent === true ||
          !(yield* bots.isBot(botThreadId))
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a bot can read Nuko maintenance status.",
          });
        }
        const threads = yield* Effect.serviceOption(
          ThreadManagementService.ThreadManagementService,
        );
        const chief =
          Option.isSome(threads) &&
          (yield* threads.value.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null)))
            ?.botConfig?.chief === true;
        const links = chief ? yield* chiefLinkHealth : null;
        // A heartbeat does not get a failure its snapshot leaves out, or it would raise it again.
        const seen = yield* seenByHeartbeat(thread);
        const results =
          seen === undefined
            ? yield* readMaintenanceResults()
            : {
                ...(seen.catchUp === undefined ? {} : { catchUp: seen.catchUp }),
                ...(seen.update === undefined ? {} : { update: seen.update }),
              };
        return { ...results, ...(links === null ? {} : { links }) };
      }),
    ),
  })),
);

const FAILURE_RETRY_MS = 15 * 60_000;

export const checkFailures = Effect.fn("NukoMaintenance.checkFailures")(function* (
  retryAfter: Map<string, number>,
) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isSome(sql)) {
    yield* flushMaintenanceFailureOutbox(sql.value).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not flush queued Nuko catch-up failures.", { cause }),
      ),
    );
  }
  const queue = path.join(baseDir, "maintenance-failures");
  if (!(yield* fs.exists(queue))) return;
  const pending = (yield* fs.readDirectory(queue)).filter((name) =>
    /^[a-f0-9-]{36}\.json$/.test(name),
  );
  if (pending.length === 0) return;

  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const roster = yield* nukoBotRoster(projection);
  const chief = nukoChief(roster);
  if (chief?.botConfig?.enabled !== true || chief.archivedAt !== null || chief.deletedAt !== null)
    return;

  yield* deliverMaintenanceFailures(queue, pending, chief, threads.sendToThread, retryAfter);
});

type SendToThread = ThreadManagementService.ThreadManagementService["Service"]["sendToThread"];

export const deliverMaintenanceFailures = Effect.fn("NukoMaintenance.deliverFailures")(function* (
  queue: string,
  pending: ReadonlyArray<string>,
  chief: { id: ThreadId; projectId: Parameters<SendToThread>[0]["projectId"] },
  send: (
    input: Parameters<SendToThread>[0],
  ) => Effect.Effect<unknown, Effect.Error<ReturnType<SendToThread>>>,
  retryAfter: Map<string, number>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* Clock.currentTimeMillis;
  for (const [file, retryAt] of retryAfter) {
    if (retryAt <= now) retryAfter.delete(file);
  }
  const defer = (file: string, error: unknown) =>
    Clock.currentTimeMillis.pipe(
      Effect.tap((at) => Effect.sync(() => retryAfter.set(file, at + FAILURE_RETRY_MS))),
      Effect.andThen(
        Effect.logWarning(
          "Could not deliver a Nuko maintenance notification.",
          { file },
          Cause.fail(error),
        ),
      ),
    );
  const failures = yield* Effect.forEach(
    pending.filter((file) => !retryAfter.has(file)),
    (file) =>
      fs.readFileString(path.join(queue, file)).pipe(
        Effect.flatMap(decodeFailure),
        Effect.map((result) => ({ file, result })),
        Effect.catch((error) => defer(file, error).pipe(Effect.as(null))),
      ),
  );
  const ordered = failures
    .filter((entry) => entry !== null)
    .sort((left, right) => left.result.at.localeCompare(right.result.at));
  for (const { file, result } of ordered) {
    yield* Effect.gen(function* () {
      const failed = result.status === "failed";
      const suffix = `${noticeKey(result)}-${failed ? result.kind : "bot-paths"}`;
      const marker = path.join(queue, `sent-${suffix}`);
      // An old marker records the whole night and doesn't identify the job.
      const marked =
        (yield* fs.exists(marker)) ||
        (failed &&
          result.cycle === undefined &&
          (yield* fs.exists(path.join(queue, `sent-${result.night}`))));
      if (!marked) {
        const key = `${NUKO_MAINTENANCE_MESSAGE_PREFIX}${suffix}`;
        const id = MessageId.make(key);
        const legacyId = MessageId.make(`${NUKO_MAINTENANCE_MESSAGE_PREFIX}${result.night}`);
        // Day-keyed notices predate cycles, so they answer only for records without one.
        const legacyApplies = failed && result.cycle === undefined;
        const messages = yield* projection.getMessagesById(
          chief.id,
          legacyApplies ? [id, legacyId] : [id],
        );
        const legacy = messages.get(legacyId);
        const alreadyDelivered =
          messages.get(id)?.role === "user" ||
          (legacyApplies &&
            legacy?.role === "user" &&
            legacy.notification?.summary.startsWith(`Nuko ${result.kind} failed at `) === true);
        if (!alreadyDelivered) {
          const summary = failed
            ? `Nuko ${result.kind} failed at ${result.step ?? "an unknown step"}.`
            : "Nuko catch-up kept ownership of Bot paths changed by upstream.";
          const upstream = result.upstream.main ? ` Upstream main ${result.upstream.main}.` : "";
          yield* send({
            threadId: chief.id,
            projectId: chief.projectId,
            commandId: CommandId.make(key),
            messageId: id,
            // A later run can replace last.json, so the notice carries this failure's details.
            text: `${summary}${upstream}${failed && result.reason ? ` Reason: ${result.reason}` : ""} Log: ${result.logPath}. Read t3_bot_nuko_status for the latest result, then use send_to_user to tell ${ownerWords().name}.`,
            notification: {
              source: { kind: "system" },
              outcome: failed ? "failed" : "updated",
              summary,
            },
            mode: "queue",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
          }).pipe(
            // A started notice has a notification item, which sendToThread's user-item read skips.
            Effect.catchTags({
              ThreadManagementDurableRunProjectionError: (error) =>
                projection
                  .getMessagesById(chief.id, [id])
                  .pipe(
                    Effect.flatMap((messages) =>
                      messages.get(id)?.role === "user" ? Effect.void : Effect.fail(error),
                    ),
                  ),
            }),
          );
        }
        yield* fs.writeFileString(marker, "");
      }
      yield* fs.remove(path.join(queue, file), { force: true });
    }).pipe(Effect.catch((error) => defer(file, error)));
  }
});

export function registerNukoMaintenance(
  register: typeof import("../mcp/McpHttpServer.ts").toolkitRegistration,
) {
  const delivery = Effect.gen(function* () {
    const retryAfter = new Map<string, number>();
    return yield* checkFailures(retryAfter).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check for Nuko maintenance notifications.", cause),
      ),
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.forever,
    );
  }).pipe(Effect.forkScoped({ startImmediately: true }), Effect.asVoid);
  const linkHealth = checkLinkHealth().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not check Nuko link health.", { cause })),
    Effect.andThen(Effect.sleep(OPEN_WORK_THRESHOLDS.linkProbeEveryMs)),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
    Effect.asVoid,
  );
  return Layer.mergeAll(
    register(NukoMaintenanceToolkit, nukoMaintenanceHandlers),
    Layer.effectDiscard(delivery),
    Layer.effectDiscard(linkHealth),
  );
}
