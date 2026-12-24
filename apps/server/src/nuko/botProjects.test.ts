import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type Project as ProjectRecord,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";

import * as Project from "../project/ProjectService.ts";
import { NUKO_CHIEF_PROJECTS_PREVIEW, nukoMemoryReadProjects } from "./botProjects.ts";

const here = EnvironmentId.make("environment:here");
const there = EnvironmentId.make("environment:there");
const listed = (environmentId: EnvironmentId, id: string) => ({
  environmentId,
  projectId: ProjectId.make(id),
});

let reads = 0;
const projects = Layer.mock(Project.ProjectService)({
  getById: (projectId) =>
    Effect.sync(() => {
      reads += 1;
      return projectId === "app"
        ? Option.some({ id: projectId, title: "acme/app" } as ProjectRecord)
        : Option.none();
    }),
});

it.effect("names this machine's projects, marks deleted ones gone, and keeps others as ids", () =>
  Effect.gen(function* () {
    const ada = {
      id: "ada",
      name: "Ada",
      lineage: { parentThreadId: null },
      botConfig: { projects: [listed(here, "app"), listed(here, "old"), listed(there, "infra")] },
    };
    const fields = yield* nukoMemoryReadProjects(ada, [ada], here);
    assert.deepEqual(fields, {
      projects: [
        { projectId: ProjectId.make("app"), title: "acme/app" },
        { projectId: ProjectId.make("old"), gone: true },
        { environmentId: there, projectId: ProjectId.make("infra") },
      ],
    });
  }).pipe(Effect.provide(projects)),
);

it.effect("names the home project apart from the projects it looks after", () =>
  Effect.gen(function* () {
    const ada = {
      id: "ada",
      name: "Ada",
      lineage: { parentThreadId: null },
      botConfig: { homeProject: listed(here, "app") },
    };
    assert.deepEqual(yield* nukoMemoryReadProjects(ada, [ada], here), {
      homeProject: { projectId: ProjectId.make("app"), title: "acme/app" },
      homeProjectNote: "Check that you can read this project's files before you rely on them.",
    });
  }).pipe(Effect.provide(projects)),
);

it.effect("marks a missing local home folder unavailable without changing ordinary listings", () =>
  Effect.gen(function* () {
    const ada = {
      id: "ada",
      name: "Ada",
      lineage: { parentThreadId: null },
      botConfig: { projects: [listed(here, "app")], homeProject: listed(here, "app") },
    };
    const homeRecord = {
      id: ProjectId.make("app"),
      title: "acme/app",
      workspaceRoot: "/synthetic/bot-home",
    } as ProjectRecord;
    const fields = yield* nukoMemoryReadProjects(ada, [ada], here).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(Project.ProjectService)({
            getById: () => Effect.succeedSome(homeRecord),
          }),
          FileSystem.layerNoop({
            stat: (root) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: root,
                }),
              ),
          }),
        ),
      ),
    );
    const description = { projectId: ProjectId.make("app"), title: "acme/app" };
    assert.deepEqual<unknown>(fields, {
      projects: [description],
      homeProject: { ...description, unavailable: true },
      homeProjectNote:
        "You cannot use this home project's files here, so this session runs in a scratch folder.",
    });
  }),
);

it.effect("shows the chief a count and the first few of each other Bot's projects", () =>
  Effect.gen(function* () {
    const many = Array.from({ length: 8 }, (_, index) => listed(there, `p${index}`));
    const nico = {
      id: "nico",
      name: "Nico",
      lineage: { parentThreadId: null },
      botConfig: { chief: true as const },
    };
    const ada = {
      id: "ada",
      name: "Ada",
      lineage: { parentThreadId: null },
      botConfig: { projects: [listed(here, "app")] },
    };
    const bea = {
      id: "bea",
      name: "Bea",
      lineage: { parentThreadId: null },
      botConfig: { projects: [listed(here, "app"), ...many] },
    };
    const cal = { id: "cal", name: "Cal", lineage: { parentThreadId: null }, botConfig: {} };
    const roster = [nico, ada, bea, cal];
    reads = 0;
    const fields = yield* nukoMemoryReadProjects(nico, roster, here);
    assert.deepEqual(fields.otherBotsProjects?.[0], {
      threadId: ThreadId.make("ada"),
      name: "Ada",
      count: 1,
      projects: [{ projectId: ProjectId.make("app"), title: "acme/app" }],
    });
    assert.strictEqual(fields.otherBotsProjects?.[1]?.count, 9);
    assert.strictEqual(fields.otherBotsProjects?.[1]?.projects.length, NUKO_CHIEF_PROJECTS_PREVIEW);
    // A project two Bots list is read once.
    assert.strictEqual(reads, 1);
    // An ordinary Bot sees only its own list, and none without one.
    assert.deepEqual(yield* nukoMemoryReadProjects(cal, roster, here), {});
  }).pipe(Effect.provide(projects)),
);
