import {
  EnvironmentId,
  type NukoBotProject,
  type NukoNamedChainBot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Project from "../project/ProjectService.ts";
import { nukoHomeDirectoryAvailable } from "./botHome.ts";
import * as ReadOutcome from "./readOutcome.ts";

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

const NukoListedHomeProject = Schema.Struct({
  ...NukoListedProject.fields,
  /** The local project exists, but its folder cannot be used. */
  unavailable: Schema.optional(Schema.Literal(true)),
});

/** What t3_bot_memory_read adds: the Bot's projects and, for the chief, a preview of every other Bot's. */
export const NukoMemoryReadProjectFields = {
  projects: Schema.optional(Schema.Array(NukoListedProject)),
  /** Your configured home project. Changes to its files go to workers. */
  homeProject: Schema.optional(NukoListedHomeProject),
  homeProjectNote: Schema.optional(Schema.String),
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

interface ProjectDescription {
  readonly project: NukoListedProject;
  readonly workspaceRoot?: string;
}

/** Each distinct local project is read once, even if it is also the Bot's home. */
const makeProjectLookup = Effect.fn("Nuko.makeProjectLookup")(function* (here: string) {
  const projects = yield* Effect.serviceOption(Project.ProjectService);
  const cache = new Map<string, ProjectDescription>();
  const lookup = (entry: NukoBotProject): Effect.Effect<ProjectDescription> => {
    if (entry.environmentId !== here) {
      return Effect.succeed({
        project: { environmentId: entry.environmentId, projectId: entry.projectId },
      });
    }
    const cached = cache.get(keyOf(entry));
    if (cached !== undefined) return Effect.succeed(cached);
    if (Option.isNone(projects)) return Effect.succeed({ project: { projectId: entry.projectId } });
    return ReadOutcome.fromOption(projects.value.getById(entry.projectId)).pipe(
      Effect.map((outcome): ProjectDescription => {
        if (outcome._tag === "present") {
          return {
            project: { projectId: entry.projectId, title: outcome.value.title },
            workspaceRoot: outcome.value.workspaceRoot,
          };
        }
        return outcome._tag === "absent"
          ? { project: { projectId: entry.projectId, gone: true } }
          : { project: { projectId: entry.projectId } };
      }),
      Effect.tap((described) => Effect.sync(() => cache.set(keyOf(entry), described))),
    );
  };
  const describe = (listed: ReadonlyArray<NukoBotProject>) =>
    Effect.forEach(listed, (entry) => lookup(entry).pipe(Effect.map(({ project }) => project)));
  return { lookup, describe };
});

export const makeProjectDescriber = (here: string) =>
  makeProjectLookup(here).pipe(Effect.map(({ describe }) => describe));

const describeHome = Effect.fn("Nuko.describeHome")(function* (description: ProjectDescription) {
  const { project, workspaceRoot } = description;
  if (workspaceRoot === undefined) return project;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  if (Option.isNone(fileSystem)) return project;
  const available = yield* nukoHomeDirectoryAvailable(workspaceRoot).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem.value),
  );
  return available ? project : { ...project, unavailable: true as const };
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
  const { describe, lookup } = yield* makeProjectLookup(here);
  const projects = yield* describe(own);
  const homeProject =
    home === undefined ? undefined : yield* lookup(home).pipe(Effect.flatMap(describeHome));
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
    ...(homeProject === undefined
      ? {}
      : {
          homeProject,
          homeProjectNote:
            "unavailable" in homeProject || "gone" in homeProject || home?.environmentId !== here
              ? "You cannot use this home project's files here, so this session runs in a scratch folder."
              : "Check that you can read this project's files before you rely on them.",
        }),
    ...(previews.length === 0 ? {} : { otherBotsProjects: previews }),
  };
});
