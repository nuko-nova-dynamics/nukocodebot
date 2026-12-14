import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId } from "../baseSchemas.ts";

/** A Bot's list stays small: it rides on every update of the Bot's thread. */
export const NUKO_BOT_PROJECTS_MAX = 50;

/**
 * A project a Bot looks after: the machine it lives on and its id there. The project may be on
 * another machine than the Bot, and several Bots may list it. Nothing is owned or locked.
 */
export const NukoBotProject = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type NukoBotProject = typeof NukoBotProject.Type;

export interface NukoProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

export const nukoSameProject = (left: NukoProjectRef, right: NukoProjectRef): boolean =>
  left.environmentId === right.environmentId && left.projectId === right.projectId;

/** The list after removing `remove` and then adding `add`. Adding a listed project changes nothing. */
export function nukoBotProjectsAfter<P extends NukoProjectRef>(
  projects: ReadonlyArray<P> | undefined,
  change: { readonly add?: P | undefined; readonly remove?: P | undefined },
): ReadonlyArray<P> {
  const { add, remove } = change;
  const kept = (projects ?? []).filter(
    (project) => remove === undefined || !nukoSameProject(project, remove),
  );
  return add === undefined || kept.some((project) => nukoSameProject(project, add))
    ? kept
    : [...kept, add];
}

interface ProjectListingBot {
  readonly botConfig?: { readonly projects?: ReadonlyArray<NukoProjectRef> | undefined } | null;
}

/** The Bots whose list holds any of `projects`, such as every checkout of one project. */
export function nukoBotsLookingAfter<T extends ProjectListingBot>(
  bots: ReadonlyArray<T>,
  projects: ReadonlyArray<NukoProjectRef>,
): ReadonlyArray<T> {
  return bots.filter((bot) =>
    (bot.botConfig?.projects ?? []).some((listed) =>
      projects.some((project) => nukoSameProject(listed, project)),
    ),
  );
}

/** How many matches the add picker shows; typing narrows the rest. */
export const NUKO_PROJECT_PICKER_LIMIT = 40;

interface PickableProject {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly isScratch?: true | undefined;
  readonly archivedAt?: string | null | undefined;
}

/**
 * What the add picker offers: projects on connected machines that the Bot does not list yet,
 * matching every word of `query` in the title or machine name, by machine then title.
 */
export function nukoProjectChoices<P extends PickableProject>(input: {
  readonly projects: ReadonlyArray<P>;
  readonly listed: ReadonlyArray<NukoProjectRef>;
  readonly machines: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>;
  readonly query: string;
}): {
  readonly choices: ReadonlyArray<{ readonly project: P; readonly machine: string }>;
  readonly more: number;
} {
  const words = input.query
    .toLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== "");
  const labels = new Map(input.machines.map((machine) => [machine.environmentId, machine.label]));
  const matches = input.projects.flatMap((project) => {
    const machine = labels.get(project.environmentId);
    if (machine === undefined || project.isScratch === true || project.archivedAt != null)
      return [];
    const ref = { environmentId: project.environmentId, projectId: project.id };
    if (input.listed.some((listed) => nukoSameProject(listed, ref))) return [];
    const haystack = `${project.title} ${machine}`.toLowerCase();
    return words.every((word) => haystack.includes(word)) ? [{ project, machine }] : [];
  });
  matches.sort(
    (left, right) =>
      left.machine.localeCompare(right.machine) ||
      left.project.title.localeCompare(right.project.title),
  );
  return {
    choices: matches.slice(0, NUKO_PROJECT_PICKER_LIMIT),
    more: Math.max(0, matches.length - NUKO_PROJECT_PICKER_LIMIT),
  };
}

/**
 * What the home picker offers: projects on the Bot's own machine other than its current home,
 * since a Bot runs only in a home on the machine it lives on.
 */
export function nukoHomeProjectChoices<P extends PickableProject>(input: {
  readonly projects: ReadonlyArray<P>;
  readonly environmentId: string;
  readonly home: NukoProjectRef | undefined;
  readonly query: string;
}) {
  return nukoProjectChoices({
    projects: input.projects,
    listed: input.home === undefined ? [] : [input.home],
    machines: [{ environmentId: input.environmentId, label: "" }],
    query: input.query,
  });
}

/** Every project a new Bot on `environmentId` can take as its home, by title, for a form. */
export function nukoHomeProjectOptions<P extends PickableProject>(
  projects: ReadonlyArray<P>,
  environmentId: string,
): ReadonlyArray<P> {
  return projects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        project.isScratch !== true &&
        project.archivedAt == null,
    )
    .sort((left, right) => left.title.localeCompare(right.title));
}
