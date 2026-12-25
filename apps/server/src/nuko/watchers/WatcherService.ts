// oxlint-disable effecttsgo/node-builtin-import -- Runs the source's own CLI (gh, behest) with fixed arguments and hashes snapshot batch keys.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import type { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ScheduledTask, ScheduledTaskWebhookFilter } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../../config.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { renderWebhookPrompt } from "../../scheduledTasks/webhookTemplate.ts";
import { forkParkedFiber } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { checkSafeFilePath, type FileProbeResult, probeSafeFile } from "../fileProbe.ts";
import { resolveServerProtectedFolders } from "../fileRead/serverProtectedFolders.ts";
import { fetchPublicHttp, type SafeHttpResponse, validatePublicHttpUrl } from "../httpSafety.ts";
import { nukoLoginPath } from "../loginPath.ts";
import { NukoRestartPause } from "../restartPause.ts";
import {
  activeOccurrences,
  findOccurrence,
  findRoutineOwner,
  HANDED_OFF_REASON,
  lastStartedAt,
} from "../routines/routineStore.ts";
import { webhookEveryMs } from "../routines/routineTriggers.ts";
import {
  type BehestAccess,
  batchBody,
  behestAccess,
  behestCommand,
  behestEventsUrl,
  eventMatches,
  fileEntryFromProbe,
  type FileWatchEntry,
  githubCommand,
  githubStart,
  httpStartCursor,
  readBehest,
  readFilesChanges,
  readGithub,
  readHttpChange,
  sameSource,
  type WatchCommand,
  type WatchCursor,
  type WatchEvent,
  type WatchRead,
  type WatchSource,
  watchRequest,
} from "./sources.ts";
import {
  deleteWatcher,
  ensureWatcherTable,
  listWatchers,
  recordPoll,
  upsertWatcher,
  type WatcherRecord,
  type WatchPending,
} from "./watcherStore.ts";

/** How often a due watcher reads its source: a plain command, never a model turn. */
const WATCH_POLL_MS = 55_000;
/** Events one run receives, within a size budget; the rest wait for the next run. */
const WATCH_BATCH = 25;
/** Room under the provider's prompt limit for the run text Nuko adds after the routine's prompt. */
const WATCH_PROMPT_CHARS = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - 4_000;
/** A pending batch whose worker never appeared by then is read again. */
const WATCH_PENDING_MS = 10 * 60_000;
const WATCH_DEFAULT_DAILY_CAP = 12;
export const WATCH_MAX_DAILY_CAP = 48;

export class WatcherError extends Schema.TaggedError<WatcherError>()("NukoWatcherError", {
  message: Schema.String,
}) {}

export class WatchRunError extends Schema.TaggedError<WatchRunError>()("NukoWatchRunError", {
  message: Schema.String,
  /** The source's command is not on the server's PATH. */
  notInstalled: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Reads a source: CLI stdout, Behest events, HTTP responses, or file probes. Tests replace it. */
export class WatchRunner extends Context.Service<
  WatchRunner,
  {
    readonly run: (command: WatchCommand) => Effect.Effect<string, WatchRunError>;
    readonly behestEvents: (after: number | "latest") => Effect.Effect<string, WatchRunError>;
    readonly httpGet?: (
      url: string,
      options?: { readonly etag?: string | null; readonly lastModified?: string | null },
    ) => Effect.Effect<SafeHttpResponse, WatchRunError>;
    readonly probeFile?: (path: string) => Effect.Effect<FileProbeResult, WatchRunError>;
  }
>()("t3/nuko/watchers/WatcherService/WatchRunner") {}

const RUN_TIMEOUT_MS = 60_000;

const execute = (command: WatchCommand, path: string) =>
  Effect.callback<string, WatchRunError>((resume) => {
    NodeChildProcess.execFile(
      command.command,
      [...command.args],
      { timeout: RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PATH: path } },
      (error, stdout, stderr) => {
        if (error === null) return resume(Effect.succeed(stdout));
        const detail = String(stderr).trim().split("\n").at(-1) ?? "";
        resume(
          Effect.fail(
            new WatchRunError({
              message: `${command.command} failed: ${detail || error.message}`,
              ...((error as NodeJS.ErrnoException).code === "ENOENT" ? { notInstalled: true } : {}),
            }),
          ),
        );
      },
    );
  });

const NO_BEHEST_TOKEN =
  "No Behest token is saved on this server. Add Behest's MCP server (https://atmybehest.com/mcp) with the agent token in its Authorization header to watch Behest.";

const decodeBehestPage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      events: Schema.Array(Schema.Unknown),
      cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
);

/**
 * One read of Behest's events over HTTP. The token goes only in the header: error text never
 * carries it, and a redirect, which could take it to another origin, is refused.
 */
const fetchBehestEvents = Effect.fn("WatchRunner.fetchBehestEvents")(
  function* (access: BehestAccess, after: number | "latest") {
    // Scoped, so a response left unread (an error status) closes its connection.
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const token = access.authorization.replace(/^bearer\s+/iu, "");
    const fail = (message: string) =>
      new WatchRunError({ message: token === "" ? message : message.replaceAll(token, "[token]") });
    const response = yield* http
      .execute(
        HttpClientRequest.get(behestEventsUrl(access.apiBase, after)).pipe(
          HttpClientRequest.setHeader("Authorization", access.authorization),
          HttpClientRequest.acceptJson,
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError((error) => fail(`Could not reach Behest: ${error.message}`)),
      );
    if (response.status === 401 || response.status === 403) {
      return yield* fail(
        `Behest answered ${response.status}. Check the Behest token saved for its MCP server.`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(`Behest answered ${response.status}.`);
    }
    const text = yield* response.text.pipe(
      Effect.mapError(() => fail("Could not read Behest's answer.")),
    );
    if (Option.isNone(decodeBehestPage(text)))
      return yield* fail("Behest did not return events and a cursor.");
    return text;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () =>
      Effect.fail(new WatchRunError({ message: "Behest did not answer within 30 seconds." })),
  }),
);

/**
 * Behest is read over HTTP with the token saved for its MCP server; without one, through the
 * `behest` CLI when the server has it. `run` executes a CLI command.
 */
export const makeRunnerLayer = (
  run: (command: WatchCommand) => Effect.Effect<string, WatchRunError>,
) =>
  Layer.effect(
    WatchRunner,
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const http = yield* HttpClient.HttpClient;
      const behestEvents = Effect.fn("WatchRunner.behestEvents")(function* (
        after: number | "latest",
      ) {
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new WatchRunError({ message: "Could not read the server's settings.", cause }),
          ),
        );
        const access = behestAccess(current.mcpServers);
        if (access === null) {
          return yield* run(behestCommand(after)).pipe(
            Effect.catchIf(
              (error) => error.notInstalled === true,
              () => Effect.fail(new WatchRunError({ message: NO_BEHEST_TOKEN })),
            ),
          );
        }
        return yield* fetchBehestEvents(access, after).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );
      });
      return WatchRunner.of({ run, behestEvents });
    }),
  );

export const runnerLayer = makeRunnerLayer(
  Effect.fn("WatchRunner.run")(function* (command: WatchCommand) {
    return yield* execute(command, yield* nukoLoginPath());
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

export interface Watcher {
  readonly taskId: ScheduledTaskId;
  readonly botThreadId: ThreadId;
  readonly source: WatchSource;
  readonly filters: ReadonlyArray<ScheduledTaskWebhookFilter>;
  readonly dailyCap: number;
  readonly runsToday: number;
  readonly lastPollAt: string | null;
  readonly lastDeliveryAt: string | null;
  readonly lastError: string | null;
}

export class WatcherService extends Context.Service<
  WatcherService,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<Watcher>, WatcherError>;
    /** Attaches a source to one of the Bot's webhook routines, or changes it. */
    readonly save: (input: {
      readonly taskId: ScheduledTaskId;
      readonly botThreadId: ThreadId;
      readonly source: WatchSource;
      readonly filters?: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined;
      readonly dailyCap?: number | undefined;
    }) => Effect.Effect<Watcher, WatcherError>;
    readonly remove: (input: {
      readonly taskId: ScheduledTaskId;
      readonly botThreadId: ThreadId;
    }) => Effect.Effect<void, WatcherError>;
    /** Reads every due source once and hands what matched to its routine. */
    readonly pollDue: () => Effect.Effect<void>;
  }
>()("t3/nuko/watchers/WatcherService") {}

const utcDay = (iso: string) => iso.slice(0, 10);
const clipError = (message: string) =>
  message.length <= 300 ? message : `${message.slice(0, 300)}…`;

/** Moves a cursor past one consumed event. GitHub and files keep one position per item. */
const advance = (base: WatchCursor, next: WatchCursor): WatchCursor => {
  if (base.type === "github" && next.type === "github") {
    return { type: "github", repos: { ...base.repos, ...next.repos } };
  }
  if (base.type === "files" && next.type === "files") {
    return { type: "files", entries: { ...base.entries, ...next.entries } };
  }
  return next;
};

const toWatcher = (record: WatcherRecord, today: string): Watcher => ({
  taskId: record.taskId,
  botThreadId: record.botThreadId,
  source: record.source,
  filters: record.filters,
  dailyCap: record.dailyCap,
  runsToday: record.capDay === today ? record.capCount : 0,
  lastPollAt: record.lastPollAt,
  lastDeliveryAt: record.lastDeliveryAt,
  lastError: record.lastError,
});

/** Why a routine cannot take a watcher's events, if it cannot. */
const watcherRoutineProblem = (task: ScheduledTask): string | null => {
  const schedule = task.schedule;
  if (schedule.type !== "webhook") {
    return "A watcher feeds a webhook routine. Save the routine with schedule {type:'webhook'} first.";
  }
  if (schedule.signature !== null) {
    return "This routine checks a webhook signature, which a watcher's events do not carry. Save it without one.";
  }
  // The watcher's own filters decide; the routine's would judge, merge or drop whole batches.
  if ((schedule.filters?.length ?? 0) > 0 || schedule.dedupe !== undefined) {
    return "This routine has webhook filters or dedupe. Put filters on the watcher and save the routine without them.";
  }
  if (
    !/\{\{\s*(body|request|body\.events(\[\](\.[A-Za-z0-9_-]+(\[\])?)*)?)\s*\}\}/u.test(task.prompt)
  ) {
    return "The routine's prompt must say where the events go with {{body}}.";
  }
  return null;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const runner = yield* WatchRunner;
  const restartPaused = yield* NukoRestartPause;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const resolveExtraRefusedFolders = () =>
    Option.isSome(serverConfig)
      ? Effect.promise(() => resolveServerProtectedFolders(serverConfig.value))
      : Effect.succeed<ReadonlyArray<string>>([]);
  yield* ensureWatcherTable(sql);
  // A save during a poll would have its cursor overwritten by the poll's older one.
  const lock = yield* Semaphore.make(1);
  // Retains observed snapshot batches (`http`/`files`) across transient SQLite write failures.
  const retainedSnapshots = new Map<ScheduledTaskId, WatchPending>();

  const fail = (message: string) => new WatcherError({ message });
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const runHttpGet = Effect.fn("WatcherService.runHttpGet")(function* (
    url: string,
    options?: { readonly etag?: string | null; readonly lastModified?: string | null },
  ) {
    const checked = validatePublicHttpUrl(url);
    if (typeof checked === "string") {
      return yield* new WatchRunError({ message: checked });
    }
    if (runner.httpGet !== undefined) {
      return yield* runner.httpGet(url, options);
    }
    return yield* fetchPublicHttp(url, options).pipe(
      Effect.mapError((error) => new WatchRunError({ message: error.message })),
    );
  });

  const runProbeFile = Effect.fn("WatcherService.runProbeFile")(function* (rawPath: string) {
    const extraRefusedFolders = yield* resolveExtraRefusedFolders();
    yield* checkSafeFilePath(rawPath, { extraRefusedFolders }).pipe(
      Effect.mapError((error) => new WatchRunError({ message: error.message })),
    );
    if (runner.probeFile !== undefined) {
      return yield* runner.probeFile(rawPath);
    }
    return yield* probeSafeFile(rawPath, { extraRefusedFolders }).pipe(
      Effect.mapError((error) => new WatchRunError({ message: error.message })),
    );
  });

  const taskById = (taskId: ScheduledTaskId) =>
    scheduledTasks.list().pipe(
      Effect.map(({ tasks }) => tasks.find((task) => task.id === taskId) ?? null),
      Effect.mapError(() => fail("Could not read routines.")),
    );

  const list: WatcherService["Service"]["list"] = Effect.fn("WatcherService.list")(function* () {
    const today = utcDay(yield* nowIso);
    const records = yield* listWatchers(sql).pipe(
      Effect.mapError(() => fail("Could not read watchers.")),
    );
    return records.map((record) => toWatcher(record, today));
  });

  const ownRoutine = Effect.fn("WatcherService.ownRoutine")(function* (
    taskId: ScheduledTaskId,
    botThreadId: ThreadId,
  ) {
    const owner = yield* findRoutineOwner(sql, taskId).pipe(
      Effect.mapError(() => fail("Could not read routines.")),
    );
    const task = yield* taskById(taskId);
    if (owner === null || owner.botThreadId !== botThreadId || task === null) {
      return yield* fail("This Bot has no routine with that id.");
    }
    return task;
  });

  const save: WatcherService["Service"]["save"] = Effect.fn("WatcherService.save")(
    function* (input) {
      const task = yield* ownRoutine(input.taskId, input.botThreadId);
      const problem = watcherRoutineProblem(task);
      if (problem !== null) return yield* fail(problem);
      const existing = (yield* list()).find((watcher) => watcher.taskId === input.taskId);
      const dailyCap = input.dailyCap ?? existing?.dailyCap ?? WATCH_DEFAULT_DAILY_CAP;
      if (!Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > WATCH_MAX_DAILY_CAP) {
        return yield* fail(`dailyCap is a whole number from 1 to ${WATCH_MAX_DAILY_CAP}.`);
      }
      const readRecord = listWatchers(sql).pipe(
        Effect.map((records) => records.find((record) => record.taskId === input.taskId)),
        Effect.mapError(() => fail("Could not read watchers.")),
      );
      // Settle a batch already handed over first, so its run is neither sent again nor uncounted.
      const before = yield* readRecord;
      const beforePending = retainedSnapshots.get(input.taskId) ?? before?.pending ?? null;
      if (before !== undefined && beforePending !== null) {
        const beforeDispatched =
          beforePending.dispatched === true ||
          (beforePending.dispatched === undefined && beforePending.deliveryId !== null);
        if (beforeDispatched) {
          yield* settlePending({ ...before, pending: beforePending }, yield* nowIso).pipe(
            Effect.mapError(() => fail("Could not save the watcher.")),
          );
        }
      }
      const settled = yield* readRecord;
      const settledPending = retainedSnapshots.get(input.taskId) ?? settled?.pending ?? null;
      if (
        settled !== undefined &&
        settledPending !== null &&
        !sameSource(settled.source, input.source)
      ) {
        return yield* fail(
          "Events are still being handed to this routine. Change the source in a minute.",
        );
      }
      const previous = settled?.cursor ?? null;
      const cursor = yield* startCursor(input.source, previous).pipe(
        Effect.mapError((error) => fail(`Could not read the source: ${error.message}`)),
      );
      yield* upsertWatcher(sql, {
        taskId: input.taskId,
        botThreadId: input.botThreadId,
        source: input.source,
        filters: input.filters ?? existing?.filters ?? [],
        dailyCap,
        cursor,
      }).pipe(Effect.mapError(() => fail("Could not save the watcher.")));
      const saved = (yield* list()).find((watcher) => watcher.taskId === input.taskId);
      if (saved === undefined) return yield* fail("Could not save the watcher.");
      return saved;
    },
    (effect) => lock.withPermits(1)(effect),
  );

  const remove: WatcherService["Service"]["remove"] = Effect.fn("WatcherService.remove")(
    function* (input) {
      yield* ownRoutine(input.taskId, input.botThreadId);
      yield* deleteWatcher(sql, input.taskId).pipe(
        Effect.mapError(() => fail("Could not remove the watcher.")),
      );
      retainedSnapshots.delete(input.taskId);
    },
    (effect) => lock.withPermits(1)(effect),
  );

  /**
   * Where reading starts for this source: a kept repository or Behest cursor keeps its place,
   * anything new starts now, so a watcher reports only what happens after it is attached.
   */
  const startCursor = Effect.fn("WatcherService.startCursor")(function* (
    source: WatchSource,
    previous: WatchCursor | null,
  ) {
    if (source.type === "behest") {
      if (previous?.type === "behest") return previous;
      return readBehest(yield* runner.behestEvents("latest")).cursor;
    }
    if (source.type === "http") {
      const checked = validatePublicHttpUrl(source.url);
      if (typeof checked === "string") return yield* new WatchRunError({ message: checked });
      if (previous?.type === "http" && previous.url === source.url) return previous;
      const initial = yield* runHttpGet(source.url);
      return httpStartCursor(source.url, initial);
    }
    if (source.type === "files") {
      const known = previous?.type === "files" ? previous.entries : {};
      const entries: Record<string, FileWatchEntry> = {};
      for (const rawPath of source.paths) {
        const extraRefusedFolders = yield* resolveExtraRefusedFolders();
        yield* checkSafeFilePath(rawPath, { extraRefusedFolders }).pipe(
          Effect.mapError((error) => new WatchRunError({ message: error.message })),
        );
        const existing = known[rawPath];
        if (existing !== undefined) {
          entries[rawPath] = existing;
        } else {
          entries[rawPath] = fileEntryFromProbe(yield* runProbeFile(rawPath));
        }
      }
      return { type: "files", entries } satisfies WatchCursor;
    }
    const known = previous?.type === "github" ? previous.repos : {};
    const fresh = githubStart(
      source.repos.filter((repo) => known[repo] === undefined),
      DateTime.toEpochMillis(yield* DateTime.now),
    );
    return {
      type: "github",
      repos: Object.fromEntries(
        source.repos.map((repo) => [
          repo,
          known[repo] ?? (fresh.type === "github" ? fresh.repos[repo]! : { since: "", seen: [] }),
        ]),
      ),
    } satisfies WatchCursor;
  });

  /**
   * Reads the source from its cursor. `start` is where reading began; `cursor` is past every
   * event read. A GitHub repository or file path that fails keeps its place and is named in `errors`.
   */
  const read = Effect.fn("WatcherService.read")(function* (
    source: WatchSource,
    cursor: WatchCursor | null,
  ) {
    // Isolate per-path validation/probe failures for `files` polls so one newly refused path
    // cannot abort healthy paths in the same watcher.
    if (source.type === "files" && cursor?.type === "files") {
      const probed: Array<{ readonly rawPath: string; readonly probe: FileProbeResult }> = [];
      const errors: Array<string> = [];
      for (const rawPath of source.paths) {
        const probe = yield* runProbeFile(rawPath).pipe(
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            errors.push(`${rawPath}: ${error instanceof Error ? error.message : String(error)}`);
            return Effect.succeed(null);
          }),
        );
        if (probe !== null) probed.push({ rawPath, probe });
      }
      const answer = readFilesChanges(cursor, probed, yield* nowIso);
      return { ...answer, start: cursor, errors };
    }
    const start = yield* startCursor(source, cursor);
    if (start.type === "behest") {
      if (cursor?.type !== "behest") return { events: [], start, cursor: start, errors: [] };
      const answer = readBehest(yield* runner.behestEvents(start.after));
      return { ...answer, start, errors: [] };
    }
    if (start.type === "http" && source.type === "http") {
      if (cursor?.type !== "http" || cursor.url !== source.url) {
        return { events: [], start, cursor: start, errors: [] };
      }
      const res = yield* runHttpGet(source.url, {
        etag: start.etag,
        lastModified: start.lastModified,
      });
      const answer = readHttpChange(start, source.url, res, yield* nowIso);
      return { ...answer, start, errors: [] };
    }
    if (start.type === "files" && source.type === "files") {
      return { events: [], start, cursor: start, errors: [] };
    }
    if (source.type !== "github" || start.type !== "github") {
      return { events: [], start, cursor: start, errors: [] };
    }
    let current = start;
    const events: Array<WatchRead["events"][number]> = [];
    const errors: Array<string> = [];
    for (const repo of source.repos) {
      const answer = yield* runner.run(githubCommand(repo, current.repos[repo]!.since)).pipe(
        Effect.map((stdout) => readGithub(current, repo, stdout)),
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
          return Effect.succeed(null);
        }),
      );
      if (answer === null) continue;
      // Each event's cursor names only its own repository, so a stop mid-list keeps the rest.
      events.push(
        ...answer.events.map(({ event, cursor: next }) => ({
          event,
          cursor: {
            type: "github",
            repos: { [repo]: (next as typeof start).repos[repo]! },
          } satisfies WatchCursor,
        })),
      );
      current = answer.cursor as typeof start;
    }
    return { events, start, cursor: current as WatchCursor, errors };
  });

  const isSnapshotSource = (source: WatchSource) =>
    source.type === "http" || source.type === "files";

  const makeSnapshotBatchKey = (
    taskId: ScheduledTaskId,
    events: ReadonlyArray<WatchEvent>,
    at: string,
    nonce = "",
  ) => {
    const digest = NodeCrypto.createHash("sha256")
      .update(`${taskId}\0${at}\0${nonce}\0${events.map((e) => e.id).join(",")}`)
      .digest("hex")
      .slice(0, 16);
    return `watch:${taskId}:${digest}`;
  };

  const recordFor =
    (taskId: ScheduledTaskId, at: string) =>
    (fields: Omit<Parameters<typeof recordPoll>[2], "at">) =>
      recordPoll(sql, taskId, { at, ...fields });

  const deliverBatch = Effect.fn("WatcherService.deliverBatch")(function* (input: {
    readonly watcher: WatcherRecord;
    readonly task: ScheduledTask;
    readonly now: string;
    readonly events: ReadonlyArray<WatchEvent>;
    readonly note: boolean;
    readonly cursor: WatchCursor;
    readonly readError: string | null;
  }) {
    const { watcher, task, now, events, note, cursor, readError } = input;
    const record = recordFor(watcher.taskId, now);
    const preserve = isSnapshotSource(watcher.source);
    const batchKey = preserve
      ? (watcher.pending?.batchKey ?? makeSnapshotBatchKey(watcher.taskId, events, now))
      : undefined;
    const stableDeliveryId = batchKey === undefined ? null : `delivery:relay:${batchKey}`;
    const queuedPending: WatchPending | undefined = preserve
      ? {
          deliveryId: stableDeliveryId,
          batchKey,
          dispatched: false,
          cursor,
          at: watcher.pending?.at ?? now,
          events,
          more: note,
        }
      : undefined;

    // Retain in memory AND persist the stable batch identity BEFORE calling triggerWebhook so a
    // transient SQLite failure or webhook rejection never loses or duplicates an observed change.
    if (queuedPending !== undefined) {
      retainedSnapshots.set(watcher.taskId, queuedPending);
      const saved = yield* record({
        pending: queuedPending,
        error: readError,
      }).pipe(
        Effect.map((rows) => (rows.length > 0 ? ("saved" as const) : ("missing" as const))),
        Effect.catchCause(() => Effect.succeed("error" as const)),
      );
      if (saved === "missing") {
        retainedSnapshots.delete(watcher.taskId);
        return;
      }
      if (saved === "error") return;
      retainedSnapshots.delete(watcher.taskId);
    }

    const [tokenRow] = yield* sql<{ webhook_token: string | null }>`
      SELECT webhook_token FROM scheduled_tasks WHERE task_id = ${task.id}
    `;
    if (tokenRow?.webhook_token == null) {
      yield* record({
        ...(queuedPending === undefined ? {} : { pending: queuedPending }),
        error: "The routine has no webhook to deliver to.",
      }).pipe(Effect.ignore);
      return;
    }
    // A read can take a minute; a pause that began meanwhile holds observed snapshot events for later.
    if (yield* restartPaused) {
      return;
    }
    const request = watchRequest(watcher.source.type, batchBody(watcher.source.type, events, note));
    const result = yield* scheduledTasks
      .triggerWebhook({
        ...request,
        hookId: task.id,
        token: tokenRow.webhook_token,
        ...(batchKey === undefined ? {} : { relayDeliveryId: batchKey }),
      })
      .pipe(Effect.orElseSucceed(() => ({ _tag: "error" as const })));
    const acceptedOrDuplicate =
      result._tag === "accepted" &&
      (result.outcome === "accepted" || result.outcome === "duplicate");
    if (acceptedOrDuplicate) {
      const dispatchedPending: WatchPending =
        queuedPending !== undefined
          ? {
              ...queuedPending,
              deliveryId: result.deliveryId,
              dispatched: true,
              at: now,
            }
          : { deliveryId: result.deliveryId, dispatched: true, cursor, at: now };
      if (preserve) retainedSnapshots.set(watcher.taskId, dispatchedPending);
      const committed = yield* record({
        pending: dispatchedPending,
        error: readError,
      }).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (committed) retainedSnapshots.delete(watcher.taskId);
    } else {
      const outcome = "outcome" in result ? result.outcome : result._tag;
      yield* record({
        ...(queuedPending === undefined ? {} : { pending: queuedPending }),
        error: `The routine did not take the events (${outcome}).`,
      }).pipe(Effect.ignore);
    }
  });

  const pollOne = Effect.fn("WatcherService.pollOne")(function* (
    watcher: WatcherRecord,
    task: ScheduledTask,
    now: string,
  ) {
    const today = utcDay(now);
    const runsToday = watcher.capDay === today ? watcher.capCount : 0;
    if (runsToday >= watcher.dailyCap) return;
    if (watcher.pending?.dispatched === false && watcher.pending.events !== undefined) {
      yield* deliverBatch({
        watcher,
        task,
        now,
        events: watcher.pending.events,
        note: watcher.pending.more === true,
        cursor: watcher.pending.cursor,
        readError: watcher.lastError,
      });
      return;
    }
    const record = recordFor(watcher.taskId, now);

    const answer = yield* read(watcher.source, watcher.cursor).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return record({
          error: clipError(error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.as(null));
      }),
    );
    if (answer === null) return;
    const readError = answer.errors.length === 0 ? null : clipError(answer.errors.join("; "));

    // Events are consumed in order; matches past one batch stay unread for the next run.
    let cursor: WatchCursor = answer.start;
    const picked: Array<{ event: WatchEvent; before: WatchCursor; after: WatchCursor }> = [];
    let more = false;
    for (const { event, cursor: next } of answer.events) {
      const before = cursor;
      if (eventMatches(watcher.filters, event)) {
        if (picked.length === WATCH_BATCH) {
          more = true;
          break;
        }
        cursor = advance(cursor, next);
        picked.push({ event, before, after: cursor });
        continue;
      }
      cursor = advance(cursor, next);
    }
    if (!more) cursor = answer.cursor;

    if (picked.length === 0) {
      yield* record({ cursor, error: readError });
      return;
    }
    // The run's prompt has a size limit; what does not fit waits, and an event too large alone
    // is skipped and named.
    const requestFor = (events: ReadonlyArray<WatchEvent>, later: boolean) =>
      watchRequest(watcher.source.type, batchBody(watcher.source.type, events, later));
    const fits = (events: ReadonlyArray<WatchEvent>, later: boolean) =>
      renderWebhookPrompt(task.prompt, requestFor(events, later), "000000000000").prompt.length <=
      WATCH_PROMPT_CHARS;
    const events = () => picked.map((item) => item.event);
    // The "more" note is optional: it never costs an event its place.
    while (picked.length > 1 && !fits(events(), false)) {
      cursor = picked.pop()!.before;
      more = true;
    }
    if (!fits(events(), false)) {
      yield* record({
        cursor: picked[0]!.after,
        error: `The event ${picked[0]!.event.id} was too large for the routine's prompt and was skipped.`,
      });
      return;
    }
    const note = more && fits(events(), true);
    yield* deliverBatch({
      watcher,
      task,
      now,
      events: events(),
      note,
      cursor,
      readError,
    });
  });

  /**
   * Settles a batch the routine accepted: its cursor and run count are committed once its worker
   * started; a skipped launch, or none after a while, retries the preserved snapshot events (for
   * http/files) or reads the source again (for cursor-based sources).
   */
  const settlePending = Effect.fn("WatcherService.settlePending")(function* (
    watcher: WatcherRecord & { readonly pending: WatchPending },
    now: string,
  ) {
    const { pending } = watcher;
    if (pending.deliveryId === null) return;
    const occurrence = yield* findOccurrence(
      sql,
      `scheduled-task:${watcher.taskId}:webhook:${pending.deliveryId}`,
    );
    const record = recordFor(watcher.taskId, now);
    // Wait while the worker is being launched; startup reconciliation settles a launch a crash cut.
    if (occurrence?.state === "launching") return;
    const started =
      occurrence?.state === "running" ||
      occurrence?.state === "settled" ||
      (occurrence?.state === "abandoned" && occurrence.skipReason === HANDED_OFF_REASON);
    if (started) {
      // A run counts on the day it started, even when confirmed after midnight.
      const day = utcDay(occurrence.startedAt);
      const committed = yield* record({
        cursor: pending.cursor,
        capDay: watcher.capDay !== null && watcher.capDay > day ? watcher.capDay : day,
        capCount:
          watcher.capDay === day
            ? watcher.capCount + 1
            : watcher.capDay !== null && watcher.capDay > day
              ? watcher.capCount
              : 1,
        deliveredAt: pending.at,
        pending: null,
        error: watcher.lastError,
      }).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (committed) retainedSnapshots.delete(watcher.taskId);
    } else if (occurrence !== null || Date.parse(now) - Date.parse(pending.at) > WATCH_PENDING_MS) {
      const nextBatchKey =
        pending.events !== undefined
          ? makeSnapshotBatchKey(watcher.taskId, pending.events, now, pending.batchKey ?? "")
          : undefined;
      const nextPending: WatchPending | null =
        pending.events !== undefined
          ? {
              ...pending,
              deliveryId: nextBatchKey === undefined ? null : `delivery:relay:${nextBatchKey}`,
              batchKey: nextBatchKey,
              dispatched: false,
              at: now,
            }
          : null;
      if (nextPending !== null) retainedSnapshots.set(watcher.taskId, nextPending);
      const committed = yield* record({
        pending: nextPending,
        error: `The routine did not start for the last events${
          occurrence?.skipReason == null ? "" : ` (${occurrence.skipReason})`
        }; they will be ${pending.events !== undefined ? "delivered" : "read"} again.`,
      }).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (committed) retainedSnapshots.delete(watcher.taskId);
    }
  });

  const pollDue: WatcherService["Service"]["pollDue"] = Effect.fn("WatcherService.pollDue")(
    function* () {
      // While an update waits to restart, events stay unread and start runs after it.
      if (yield* restartPaused) return;
      const now = yield* nowIso;
      const nowMs = Date.parse(now);
      const watchers = yield* listWatchers(sql);
      if (watchers.length === 0) return;
      const { tasks } = yield* scheduledTasks.list();
      for (const rawWatcher of watchers) {
        const retained = retainedSnapshots.get(rawWatcher.taskId);
        const watcher = retained === undefined ? rawWatcher : { ...rawWatcher, pending: retained };
        const task = tasks.find((candidate) => candidate.id === watcher.taskId);
        const owner = yield* findRoutineOwner(sql, watcher.taskId);
        if (task === undefined || owner === null) {
          retainedSnapshots.delete(watcher.taskId);
          yield* deleteWatcher(sql, watcher.taskId);
          continue;
        }
        const pendingDispatched =
          watcher.pending !== null &&
          (watcher.pending.dispatched === true ||
            (watcher.pending.dispatched === undefined && watcher.pending.deliveryId !== null));
        if (pendingDispatched && watcher.pending !== null) {
          yield* settlePending({ ...watcher, pending: watcher.pending }, now);
          continue;
        }
        if (
          retained === undefined &&
          watcher.lastPollAt !== null &&
          nowMs - Date.parse(watcher.lastPollAt) < WATCH_POLL_MS
        ) {
          continue;
        }
        // A paused routine reads nothing; on resume it picks up where it stopped, within its cap.
        if (!task.enabled || owner.disabledReason !== null) continue;
        const problem = watcherRoutineProblem(task);
        if (problem !== null) {
          yield* recordPoll(sql, watcher.taskId, { at: now, error: problem });
          continue;
        }
        // Read only when the routine would start now, so no event is lost to its own limits:
        // a run still open (however old) or its rate limit would skip the delivery.
        if ((yield* activeOccurrences(sql, watcher.taskId)).length > 0) continue;
        const everyMs = webhookEveryMs(owner.approvedTrigger);
        if (everyMs > 0) {
          const last = yield* lastStartedAt(sql, watcher.taskId);
          if (last !== null && nowMs - Date.parse(last) < everyMs) continue;
        }
        yield* pollOne(watcher, task, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Nuko watcher could not poll", { taskId: watcher.taskId, cause }),
          ),
        );
      }
    },
    (effect) =>
      lock
        .withPermits(1)(effect)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Nuko watchers could not poll", { cause }),
          ),
        ),
  );

  return WatcherService.of({ list, save, remove, pollDue });
});

export const layer = Layer.effect(WatcherService, make);

/**
 * Polls every minute once the server is active, for its life; each watcher decides whether it
 * is due.
 */
export const daemon = Layer.effectDiscard(
  WatcherService.pipe(
    Effect.flatMap((watchers) =>
      forkParkedFiber(watchers.pollDue().pipe(Effect.repeat(Schedule.spaced("1 minute")))),
    ),
  ),
);
