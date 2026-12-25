import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { NukoBotProject } from "@t3tools/contracts/nuko/botProjects";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { ProjectToolkit } from "../../../mcp/toolkits/project/tools.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { linkedWorkerScope } from "../../linkedWorkerLaunches.ts";
import { nukoBotRoster } from "../../botRoster.ts";
import * as BotMemory from "../BotMemory.ts";
import { configuredSettings, type MemorySettings } from "../config.ts";
import {
  botCleanupSkipReason,
  type CleanupBotDescription,
  configuredSkippedBots,
  type SkippedCleanupBot,
} from "./exclusions.ts";
import { type CleanupBot, CLEANUP_TIME_CAP_MS, runNightlyCleanup } from "./stage.ts";

/**
 * Room past the stage's own cap: the cap is checked between steps, so the step under way (a
 * recheck, one change and its read-back, about 40 seconds at most) and the run's save finish
 * before the outer guard stops it.
 */
const OUTER_GUARD_MS = 60_000;

/**
 * The memory the nightly cleanup reads and forgets through, when a test provides one; the server
 * builds it from the configured engines.
 */
export class NightlyCleanupMemory extends Context.Service<
  NightlyCleanupMemory,
  BotMemory.BotMemory["Service"]
>()("t3/nuko/memory/nightlyCleanup/routine/NightlyCleanupMemory") {}

/** Whether the cleanup has anything to clean: it cleans Hindsight only. */
export const cleanupCanList = (settings: MemorySettings) => settings.hindsight !== undefined;

/** A project's title by its machine and id, or undefined when it cannot be read. */
export type ProjectTitleResolver = (project: NukoBotProject) => Effect.Effect<string | undefined>;

/** This server's project titles by id, or null when they cannot be read. */
export const readLocalProjectTitles = (sql: SqlClient.SqlClient) =>
  sql<{ readonly project_id: string; readonly title: string }>`
    SELECT project_id, title FROM projection_projects
  `.pipe(
    Effect.map(
      (rows): ReadonlyMap<string, string> =>
        new Map(rows.map((row) => [row.project_id, row.title])),
    ),
    Effect.orElseSucceed(() => null),
  );

/**
 * Titles by machine and project id: this machine's from its own projects, another machine's
 * through `remote` (the linked machine's own project read). Each project is read once.
 */
export const makeProjectTitleResolver = (input: {
  readonly localEnvironmentId: string | undefined;
  readonly localTitles: ReadonlyMap<string, string> | null;
  readonly remote?: ((project: NukoBotProject) => Effect.Effect<string | undefined>) | undefined;
}): ProjectTitleResolver => {
  const cache = new Map<string, string | undefined>();
  return (project) => {
    const key = `${project.environmentId}\u0000${project.projectId}`;
    if (cache.has(key)) return Effect.succeed(cache.get(key));
    const read =
      input.localEnvironmentId !== undefined && project.environmentId === input.localEnvironmentId
        ? Effect.succeed(input.localTitles?.get(project.projectId))
        : (input.remote?.(project) ?? Effect.undefined);
    return read.pipe(Effect.tap((title) => Effect.sync(() => cache.set(key, title))));
  };
};

/** What the Bot-level skip-term check reads of one Bot: name, title, and its projects' ids and names. */
export const describeCleanupBot = Effect.fn("NightlyCleanup.describeBot")(function* (
  bot: { readonly id: string; readonly name: string; readonly config: ThreadBotConfig | undefined },
  resolveTitle: ProjectTitleResolver,
) {
  const projects = [
    ...(bot.config?.projects ?? []),
    ...(bot.config?.homeProject === undefined ? [] : [bot.config.homeProject]),
  ];
  return {
    id: bot.id,
    name: bot.name,
    title: bot.config?.title,
    projects: yield* Effect.forEach(projects, (project) =>
      resolveTitle(project).pipe(Effect.map((name) => ({ id: project.projectId, name }))),
    ),
  } satisfies CleanupBotDescription;
});

/**
 * For the hand-run script's `--allow-bot` only, never the nightly stage: each allowed Bot's
 * projects whose title could not be read count as classified, not restricted. Its name, title and every
 * project id and readable title still go through the skip-term check. Returns the Bots allowed this way.
 */
export const allowUnclassifiedProjects = <T extends CleanupBotDescription>(
  described: ReadonlyArray<T>,
  allow: ReadonlySet<string>,
) => {
  const allowed: Array<string> = [];
  const bots = described.map((bot): T => {
    const projects = bot.projects ?? [];
    if (!allow.has(bot.id) || !projects.some((project) => project.name === undefined)) return bot;
    allowed.push(bot.name);
    return {
      ...bot,
      projects: projects.map((project) =>
        project.name === undefined ? { ...project, name: "" } : project,
      ),
    };
  });
  return { bots, allowed };
};

/** Splits Bots into the ones the cleanup reads and the ones it skips, by name and reason. */
export const partitionCleanupBots = (
  bots: ReadonlyArray<CleanupBotDescription & { readonly threadId: ThreadId }>,
  skipped: ReadonlySet<string>,
) => {
  const kept: Array<CleanupBot> = [];
  const left: Array<SkippedCleanupBot> = [];
  for (const bot of bots) {
    const reason = botCleanupSkipReason(bot, skipped);
    if (reason === null) kept.push({ id: bot.threadId, name: bot.name });
    else left.push({ name: bot.name, reason });
  }
  return { bots: kept, skipped: left };
};

/** Every live Bot, by id and name, and the ones whose memory the cleanup never reads. */
export const cleanupBots = (
  projection: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots" | "findThread">,
  resolveTitle: ProjectTitleResolver,
  skipped: ReadonlySet<string> = configuredSkippedBots(process.env),
) =>
  nukoBotRoster(projection).pipe(
    Effect.flatMap((bots) =>
      Effect.forEach(
        bots.filter((bot) => bot.archivedAt === null && bot.deletedAt === null),
        (bot) =>
          describeCleanupBot(
            { id: bot.id, name: bot.title, config: bot.botConfig ?? undefined },
            resolveTitle,
          ).pipe(Effect.map((description) => ({ threadId: bot.id, ...description }))),
      ),
    ),
    Effect.map((described) => partitionCleanupBots(described, skipped)),
  );

/** One linked machine's project read, bounded so a slow machine cannot hold the night. */
const LINKED_PROJECT_TIMEOUT = "10 seconds";

/**
 * Captures, once at launcher build, what the nightly memory cleanup uses. The returned stage
 * never fails and never stops the dream: what goes wrong is logged and left for the next night.
 */
export const makeNightlyCleanupRunner = Effect.gen(function* () {
  const projection = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const provided = yield* Effect.serviceOption(NightlyCleanupMemory);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  return (input: {
    readonly sql: SqlClient.SqlClient;
    readonly occurrenceId: string;
    readonly startedAt: string;
    /** The dream routine's owner: the shared memory is cleaned as this Bot. */
    readonly ownerBotThreadId: ThreadId;
    /** The owner's provider instance, for the linked-machine project reads made as it. */
    readonly ownerProviderInstanceId?: ProviderInstanceId | undefined;
    readonly settings?: MemorySettings;
  }): Effect.Effect<void> => {
    const settings = input.settings ?? configuredSettings;
    if (Option.isNone(projection) || (Option.isNone(provided) && !cleanupCanList(settings))) {
      return Effect.void;
    }
    const store = projection.value;
    const memory = Option.isSome(provided)
      ? provided.value
      : BotMemory.makeFromProjection(settings, store);
    return Effect.gen(function* () {
      const localEnvironmentId = Option.isSome(environment)
        ? yield* environment.value.getDescriptor.pipe(
            Effect.map((descriptor): string | undefined => descriptor.environmentId),
            // Unknown here: every project then reads as not classified, and its Bot is skipped.
            Effect.catchCause(() => Effect.undefined),
          )
        : undefined;
      const providerInstanceId = input.ownerProviderInstanceId;
      const resolveTitle = makeProjectTitleResolver({
        localEnvironmentId,
        localTitles: yield* readLocalProjectTitles(input.sql),
        remote:
          Option.isSome(forwarding) &&
          localEnvironmentId !== undefined &&
          providerInstanceId !== undefined
            ? (project) =>
                forwarding.value
                  .call(
                    linkedWorkerScope(
                      EnvironmentId.make(localEnvironmentId),
                      input.ownerBotThreadId,
                      providerInstanceId,
                    ),
                    ProjectToolkit.tools.t3_project_read,
                    EnvironmentId.make(project.environmentId),
                    { projectId: project.projectId },
                  )
                  .pipe(
                    Effect.timeout(LINKED_PROJECT_TIMEOUT),
                    Effect.map((found): string | undefined => found.title),
                    Effect.orElseSucceed(() => undefined),
                  )
            : undefined,
      });
      const { bots, skipped } = yield* cleanupBots(store, resolveTitle);
      const report = yield* runNightlyCleanup({
        sql: input.sql,
        memory,
        occurrenceId: input.occurrenceId,
        startedAt: input.startedAt,
        bots,
        skippedBots: skipped,
        sharedAs: bots.find((bot) => bot.id === input.ownerBotThreadId) ?? null,
        mode: "apply",
      });
      yield* Effect.logInfo("The nightly memory cleanup finished.", {
        night: report.night,
        removed: report.removed,
        capped: report.capped,
        failed: report.failed,
        reconciled: report.reconciled,
        timedOut: report.timedOut,
        skippedBots: report.skippedBots,
        notChecked: report.notChecked,
      });
    }).pipe(
      Effect.timeoutOption(CLEANUP_TIME_CAP_MS + OUTER_GUARD_MS),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("The nightly memory cleanup failed.", { cause }),
      ),
    );
  };
});
