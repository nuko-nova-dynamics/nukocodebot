import {
  EnvironmentId,
  type NukoBotProject,
  type NukoNamedChainBot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Project from "../project/ProjectService.ts";

/** How many of each other Bot's projects the chief's memory read shows. */
export const NUKO_CHIEF_PROJECTS_PREVIEW = 5;

/** One project a Bot looks after, as t3_bot_memory_read shows it. */
export const NukoListedProject = Schema.Struct({
  /** Absent for this machine, like the `environmentId` other tools take. */
  environmentId: Schema.optional(EnvironmentId),
  projectId: ProjectId,
  /** Known for this machine's projects; read another machine's with t3_project_read. */
  title: Schema.optional(Schema.String),
  /** The project no longer exists on this machine. */
  gone: Schema.optional(Schema.Literal(true)),
});
export type NukoListedProject = typeof NukoListedProject.Type;

/** What t3_bot_memory_read adds: the Bot's projects and, for the chief, a preview of every other Bot's. */
export const NukoMemoryReadProjectFields = {
  projects: Schema.optional(Schema.Array(NukoListedProject)),
  /** The project whose folder your turns run in. Changes to its files go to workers. */
  homeProject: Schema.optional(NukoListedProject),
  otherBotsProjects: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        name: Schema.String,
        /** How many projects it lists; `projects` holds the first few. */
        count: Schema.Number,
        projects: Schema.Array(NukoListedProject),
      }),
    ),
  ),
};

const keyOf = (project: NukoBotProject) => `${project.environmentId}\u0000${project.projectId}`;

/**
 * Names `listed` the way the memory read shows it. Each distinct project on this machine is read
 * once per describer. The project service is optional: without it, titles are left out.
 */
export const makeProjectDescriber = Effect.fn("Nuko.makeProjectDescriber")(function* (
  here: string,
) {
  const projects = yield* Effect.serviceOption(Project.ProjectService);
  const cache = new Map<string, NukoListedProject>();
  const describeOne = (entry: NukoBotProject): Effect.Effect<NukoListedProject> => {
    if (entry.environmentId !== here) {
      return Effect.succeed({ environmentId: entry.environmentId, projectId: entry.projectId });
    }
    const cached = cache.get(keyOf(entry));
    if (cached !== undefined) return Effect.succeed(cached);
    if (Option.isNone(projects)) return Effect.succeed({ projectId: entry.projectId });
    return projects.value.getById(entry.projectId).pipe(
      Effect.map(
        Option.match({
          onNone: (): NukoListedProject => ({ projectId: entry.projectId, gone: true }),
          onSome: (project): NukoListedProject => ({
            projectId: entry.projectId,
            title: project.title,
          }),
        }),
      ),
      // An unreadable store says nothing about the project, so it is not called gone.
      Effect.orElseSucceed((): NukoListedProject => ({ projectId: entry.projectId })),
      Effect.tap((described) => Effect.sync(() => cache.set(keyOf(entry), described))),
    );
  };
  return (listed: ReadonlyArray<NukoBotProject>) => Effect.forEach(listed, describeOne);
});

/** The memory read's project fields for `me` among `roster`, the live Bots here. */
export const nukoMemoryReadProjects = Effect.fn("Nuko.memoryReadProjects")(function* (
  me: NukoNamedChainBot,
  roster: ReadonlyArray<NukoNamedChainBot>,
  here: string,
) {
  const own = me.botConfig?.projects ?? [];
  const home = me.botConfig?.homeProject;
  const others =
    me.botConfig?.chief === true
      ? roster.filter((bot) => bot.id !== me.id && (bot.botConfig?.projects?.length ?? 0) > 0)
      : [];
  if (own.length === 0 && others.length === 0 && home === undefined) return {};
  const describe = yield* makeProjectDescriber(here);
  const projects = yield* describe(own);
  const [homeProject] = home === undefined ? [] : yield* describe([home]);
  const previews = yield* Effect.forEach(others, (bot) => {
    const listed = bot.botConfig?.projects ?? [];
    return describe(listed.slice(0, NUKO_CHIEF_PROJECTS_PREVIEW)).pipe(
      Effect.map((preview) => ({
        threadId: ThreadId.make(bot.id),
        name: bot.name,
        count: listed.length,
        projects: preview,
      })),
    );
  });
  return {
    ...(projects.length === 0 ? {} : { projects }),
    ...(homeProject === undefined ? {} : { homeProject }),
    ...(previews.length === 0 ? {} : { otherBotsProjects: previews }),
  };
});
