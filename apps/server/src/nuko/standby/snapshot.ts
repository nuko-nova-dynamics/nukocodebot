import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { nukoBotRoster } from "../botRoster.ts";
import { EnvironmentId, IsoDateTime, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotError, BotNote, BotWatch, ThreadBotConfig } from "@t3tools/contracts/bots";
import { ProviderOptionSelections } from "@t3tools/contracts/model";
import { nukoChief, nukoIsBot, nukoDirectReports, nukoReportsTo } from "@t3tools/contracts/nuko";
import { StandbyError } from "@t3tools/contracts/nuko/standby";
import { isLiveSubagentShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { BotService } from "../../bots/BotService.ts";
import { ServerConfig } from "../../config.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "../../orchestration-v2/pullRequestWatch.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { banksForBot } from "../memory/banks.ts";
import { configuredMemory } from "../memory/config.ts";
import { RoutineService } from "../routines/RoutineService.ts";
import { activeOccurrences } from "../routines/routineStore.ts";
import { tagPreferenceLines } from "../constitution/lineage.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import { readBotCopyFiles } from "./botFiles.ts";
import { RoutineCopy, Selection, copyRoutine } from "./copyRoutine.ts";
import { StandbySummary, updateStandbySummary } from "./summary.ts";

const Identity = Schema.Struct({
  threadId: ThreadId,
  name: Schema.String,
  title: Schema.optional(Schema.String),
});
export const StandbySnapshot = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  botThreadId: ThreadId,
  name: Schema.String,
  botConfig: ThreadBotConfig,
  archivedAt: Schema.NullOr(IsoDateTime),
  chain: Schema.Struct({
    chief: Schema.NullOr(Identity),
    reportsTo: Schema.NullOr(Identity),
    reports: Schema.Array(Identity),
  }),
  preferences: Schema.String,
  notes: Schema.Array(BotNote),
  watches: Schema.Array(BotWatch),
  workers: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      threadId: ThreadId,
      name: Schema.String,
      runId: Schema.NullOr(RunId),
      seenAt: IsoDateTime,
    }),
  ),
  routines: Schema.Array(RoutineCopy),
  banks: Schema.Struct({
    url: Schema.String,
    own: Schema.String,
    shared: Schema.String,
    archives: Schema.Array(Schema.String),
    chiefOwnBanks: Schema.Array(Schema.Struct({ botThreadId: ThreadId, own: Schema.String })),
  }),
  modelSelection: Schema.Struct({
    ...Selection.fields,
    options: Schema.optionalKey(ProviderOptionSelections),
  }),
  providerDriver: ProviderDriverKind,
  summary: StandbySummary,
});
export type StandbySnapshot = typeof StandbySnapshot.Type;

export const archivedStandbyBots = Effect.fn("Standby.archivedBots")(function* () {
  const projection = yield* ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const candidates = yield* sql<{
    id: string;
  }>`
    WITH RECURSIVE project_ids(project_id) AS (
      SELECT MIN(project_id) FROM orchestration_v2_projection_threads
      UNION ALL
      SELECT (
        SELECT MIN(project_id)
        FROM orchestration_v2_projection_threads
        WHERE project_id > project_ids.project_id
      )
      FROM project_ids
      WHERE project_ids.project_id IS NOT NULL
    )
    SELECT t.thread_id AS id
    FROM project_ids p
    CROSS JOIN orchestration_v2_projection_threads t
      INDEXED BY orchestration_v2_projection_threads_project_settled_idx
      ON t.project_id = p.project_id
    WHERE p.project_id IS NOT NULL
      AND t.deleted_at IS NULL
      AND t.archived_at IS NOT NULL
      AND json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.botConfig') IS NOT NULL
      AND json_extract(t.payload_json, '$.botConfig.standbyOf') IS NULL
      AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
  `.pipe(NodeSqliteClient.readOnly);
  const archived = yield* Effect.forEach(
    candidates,
    ({ id }) => projection.findThread(ThreadId.make(id)),
    { concurrency: 8 },
  );
  return archived.filter((bot) => nukoIsBot(bot));
});

const activeGroupedWorkerIds = Effect.fn("Standby.activeGroupedWorkerIds")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
) {
  const rows = yield* sql<{ readonly id: string }>`
    SELECT t.thread_id AS id
    FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.groupedUnderThreadId') = ${botThreadId}
      AND (
        json_extract(t.payload_json, '$.settledOverride') = 'active'
        OR (
          json_extract(t.payload_json, '$.settledAt') IS NULL
          AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
        )
        OR t.thread_id IN (
          SELECT r.thread_id FROM orchestration_v2_projection_runs r
          WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          UNION ALL
          SELECT r.thread_id FROM orchestration_v2_projection_runs r
          WHERE CASE WHEN json_valid(r.payload_json)
            THEN json_type(r.payload_json, '$.delegatedCompletion.delivery') = 'object'
            ELSE 0 END
          UNION ALL
          SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
          WHERE request.status = 'pending'
          UNION ALL
          SELECT item.thread_id
          FROM orchestration_v2_projection_turn_items item
            INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
          WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
            AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
          UNION ALL
          SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
          WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
          UNION ALL
          SELECT n.thread_id FROM orchestration_v2_projection_nodes n
            INDEXED BY orchestration_v2_projection_nodes_live_idx
          WHERE n.status IN ('pending', 'starting', 'running', 'waiting')
            AND n.kind = 'root_turn' AND n.run_id IS NULL
          UNION ALL
          SELECT provider_thread.thread_id
          FROM orchestration_v2_projection_provider_threads provider_thread
          WHERE CASE WHEN json_valid(provider_thread.payload_json)
            THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
            ELSE 0 END
          UNION ALL
          SELECT w.thread_id FROM orchestration_v2_projection_threads w
            INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
          WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
            AND CASE WHEN (CASE WHEN json_valid(w.payload_json)
                THEN json_type(w.payload_json, '$.pullRequests[0]') END) IS NOT NULL
              THEN EXISTS (
                SELECT 1 FROM json_each(w.payload_json, '$.pullRequests') link
                WHERE json_type(link.value, '$.watch') IS NOT NULL
              )
              ELSE 0 END
        )
      )
  `;
  return rows.map((row) => ThreadId.make(row.id));
}, NodeSqliteClient.readOnly);

export const buildStandbySnapshot = Effect.fn("Standby.buildSnapshot")(function* (
  botThreadId: ThreadId,
  previousSummary: StandbySummary | null,
) {
  const projection = yield* ProjectionStoreV2;
  const thread = yield* projection.findThread(botThreadId);
  if (!nukoIsBot(thread) || thread.deletedAt)
    return yield* new BotError({ threadId: botThreadId, reason: "not_a_bot" });
  const botConfig = thread.botConfig;
  const homeEnvironmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
  const instance = yield* (yield* ProviderInstanceRegistry).getInstance(
    thread.modelSelection.instanceId,
  );
  if (!instance)
    return yield* new StandbyError({ message: "Home cannot resolve this bot’s model provider." });
  const config = configuredMemory;
  const banks = config && banksForBot(config, botThreadId);
  const missingBanks = new StandbyError({
    message: "Home cannot resolve this bot’s memory banks.",
  });
  if (!config || !banks?.own || !banks.shared) return yield* missingBanks;
  const bots = yield* nukoBotRoster(projection);
  const identity = (bot: typeof thread) => ({
    threadId: bot.id,
    name: bot.title,
    ...(bot.botConfig?.title ? { title: bot.botConfig.title } : {}),
  });
  const chief = nukoChief(bots);
  const manager = nukoReportsTo(thread, bots);
  const sql = yield* SqlClient.SqlClient;
  const chiefOwnBanks: Array<{ botThreadId: ThreadId; own: string }> = [];
  if (botConfig.chief) {
    // Chief recall also accepts archived bots that use prefix-derived banks.
    const archived = yield* archivedStandbyBots();
    const ids = new Set([
      ...config.bots.keys(),
      ...bots.map((bot) => bot.id),
      ...archived.map((bot) => bot.id),
    ]);
    for (const id of [...ids].sort()) {
      if (id === botThreadId) continue;
      const own = banksForBot(config, ThreadId.make(id))?.own;
      if (!own) return yield* missingBanks;
      chiefOwnBanks.push({ botThreadId: ThreadId.make(id), own });
    }
  }
  const { hasPreferences, ...files } = yield* readBotCopyFiles(
    (yield* ServerConfig).baseDir,
    botThreadId,
  );
  const store = activeConstitutionStore();
  yield* store.pinUnrecordedPreferences(botThreadId);
  const watches = yield* (yield* BotService).watches(botThreadId);
  const grouped = yield* activeGroupedWorkerIds(sql, botThreadId);
  const shells = yield* Effect.forEach([...grouped].sort(), (id) => projection.getThreadShell(id), {
    concurrency: 8,
  });
  const listing = yield* (yield* RoutineService).list();
  const routines = yield* Effect.forEach(
    listing.routines.filter((r) => r.botThreadId === botThreadId),
    Effect.fnUntraced(function* (routine) {
      const active = yield* activeOccurrences(sql, routine.task.id);
      return copyRoutine(
        routine,
        homeEnvironmentId,
        listing.timeZone ?? null,
        active.flatMap(({ occurrenceId, threadId, state, startedAt }) =>
          state === "launching" || state === "running"
            ? [{ occurrenceId, threadId, state, startedAt }]
            : [],
        ),
      );
    }),
  );
  return {
    homeEnvironmentId,
    botThreadId,
    name: thread.title,
    botConfig,
    archivedAt: thread.archivedAt && DateTime.formatIso(thread.archivedAt),
    chain: {
      chief: chief ? identity(chief) : null,
      reportsTo: manager ? identity(manager) : null,
      reports: nukoDirectReports(thread, bots).map(identity),
    },
    ...files,
    preferences: tagPreferenceLines(
      store.readPreferenceLines(botThreadId, hasPreferences ? files.preferences : null),
    ),
    watches: watches.map((watch) => ({
      ...watch,
      environmentId: watch.environmentId ?? homeEnvironmentId,
    })),
    workers: shells.flatMap((shell) =>
      shell &&
      !shell.archivedAt &&
      (isLiveSubagentShell(shell) ||
        shell.settledOverride === "active" ||
        (!shell.settledAt && shell.settledOverride !== "settled"))
        ? [
            {
              environmentId: homeEnvironmentId,
              threadId: shell.id,
              name: shell.title,
              runId: shell.activeRunId,
              seenAt: DateTime.formatIso(shell.updatedAt),
            },
          ]
        : [],
    ),
    routines,
    banks: {
      url: config.url.href,
      own: banks.own,
      shared: banks.shared,
      archives: banks.archives,
      chiefOwnBanks,
    },
    modelSelection: thread.modelSelection,
    providerDriver: instance.driverKind,
    summary: yield* updateStandbySummary(
      botThreadId,
      thread.modelSelection,
      botConfig.greets === true,
      previousSummary,
    ),
  } satisfies StandbySnapshot;
});
