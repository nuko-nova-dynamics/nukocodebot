import { describe, expect, it } from "@effect/vitest";

import { EnvironmentId, ProjectId } from "../baseSchemas.ts";
import { applyNukoBotChainUpdate, nukoBotChainRefusal } from "../nuko.ts";
import {
  NUKO_BOT_PROJECTS_MAX,
  NUKO_PROJECT_PICKER_LIMIT,
  nukoBotsLookingAfter,
  nukoHomeProjectChoices,
  nukoHomeProjectOptions,
  nukoProjectChoices,
} from "./botProjects.ts";

const project = (environment: string, id: string) => ({
  environmentId: EnvironmentId.make(environment),
  projectId: ProjectId.make(id),
});
const app = project("laptop", "app");
const infra = project("server", "infra");

describe("A Bot's projects", () => {
  it("adds once, removes, and leaves no empty list behind", () => {
    const base = { enabled: true, title: "Head of security" };
    const one = applyNukoBotChainUpdate(base, { addProject: app });
    expect(one).toEqual({ ...base, projects: [app] });
    expect(applyNukoBotChainUpdate(one, { addProject: app })).toEqual(one);
    const two = applyNukoBotChainUpdate(one, { addProject: infra });
    expect(two).toEqual({ ...base, projects: [app, infra] });
    // The same id on another machine is another project.
    expect(applyNukoBotChainUpdate(two, { removeProject: project("server", "app") })).toEqual(two);
    expect(applyNukoBotChainUpdate(one, { removeProject: app })).toEqual(base);
  });

  it("keeps the list through other chain changes", () => {
    const listed = { projects: [app] };
    expect(applyNukoBotChainUpdate(listed, { title: "Chief of staff" })).toEqual({
      projects: [app],
      title: "Chief of staff",
    });
  });

  it("refuses a project past the limit, but not one already listed", () => {
    const projects = Array.from({ length: NUKO_BOT_PROJECTS_MAX }, (_, index) =>
      project("laptop", `p${index}`),
    );
    const bots = [
      { id: "ada", name: "Ada", lineage: { parentThreadId: null }, botConfig: { projects } },
    ];
    expect(nukoBotChainRefusal({ botId: "ada", update: { addProject: infra }, bots })).toMatch(
      /Remove one first/u,
    );
    expect(
      nukoBotChainRefusal({ botId: "ada", update: { addProject: projects[0]! }, bots }),
    ).toBeNull();
  });

  it("finds every Bot that lists a project, on any of its checkouts", () => {
    const bots = [
      { id: "ada", botConfig: { projects: [app] } },
      { id: "bea", botConfig: { projects: [infra, app] } },
      { id: "cal", botConfig: {} },
      { id: "dan", botConfig: null },
    ];
    expect(nukoBotsLookingAfter(bots, [app]).map((bot) => bot.id)).toEqual(["ada", "bea"]);
    expect(
      nukoBotsLookingAfter(bots, [project("laptop", "gone"), infra]).map((bot) => bot.id),
    ).toEqual(["bea"]);
  });
});

describe("A Bot's home project", () => {
  it("sets, replaces and clears the home without touching the projects list", () => {
    const listed = { enabled: true, projects: [infra] };
    const homed = applyNukoBotChainUpdate(listed, { homeProject: app });
    expect(homed).toEqual({ ...listed, homeProject: app });
    expect(applyNukoBotChainUpdate(homed, { title: "Web lead" })).toEqual({
      ...homed,
      title: "Web lead",
    });
    expect(applyNukoBotChainUpdate(homed, { homeProject: infra })).toEqual({
      ...listed,
      homeProject: infra,
    });
    expect(applyNukoBotChainUpdate(homed, { homeProject: null })).toEqual(listed);
  });
});

describe("The add picker", () => {
  const machines = [
    { environmentId: "laptop", label: "Laptop" },
    { environmentId: "server", label: "Hermes" },
  ];
  const projects = [
    { environmentId: "laptop", id: "app", title: "acme/app" },
    { environmentId: "laptop", id: "web", title: "acme/web" },
    { environmentId: "server", id: "infra", title: "acme/infra" },
    { environmentId: "offline", id: "old", title: "acme/old" },
    { environmentId: "laptop", id: "scratch", title: "No project", isScratch: true as const },
    { environmentId: "laptop", id: "done", title: "acme/done", archivedAt: "2026-11-01T00:00:00Z" },
  ];

  it("offers connected machines' projects the Bot does not list, narrowed by every word", () => {
    const titles = (query: string) =>
      nukoProjectChoices({ projects, listed: [app], machines, query }).choices.map(
        (choice) => choice.project.title,
      );
    expect(titles("")).toEqual(["acme/infra", "acme/web"]);
    expect(titles("hermes")).toEqual(["acme/infra"]);
    expect(titles("acme web")).toEqual(["acme/web"]);
  });

  it("offers a home only from the Bot's own machine, without its current home", () => {
    const titles = (home: typeof app | undefined) =>
      nukoHomeProjectChoices({ projects, environmentId: "laptop", home, query: "" }).choices.map(
        (choice) => choice.project.title,
      );
    expect(titles(undefined)).toEqual(["acme/app", "acme/web"]);
    expect(titles(app)).toEqual(["acme/web"]);
    expect(nukoHomeProjectOptions(projects, "laptop").map((project) => project.id)).toEqual([
      "app",
      "web",
    ]);
  });

  it("shows the first matches and counts the rest", () => {
    const many = Array.from({ length: NUKO_PROJECT_PICKER_LIMIT + 3 }, (_, index) => ({
      environmentId: "laptop",
      id: `p${index}`,
      title: `p${index}`,
    }));
    const picked = nukoProjectChoices({ projects: many, listed: [], machines, query: "" });
    expect(picked.choices.length).toBe(NUKO_PROJECT_PICKER_LIMIT);
    expect(picked.more).toBe(3);
  });
});
