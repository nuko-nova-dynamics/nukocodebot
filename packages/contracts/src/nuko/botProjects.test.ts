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

describe("Bot projects & pickers", () => {
  it("adds once, removes scoped by environment, enforces cap, and matches Bots looking after a project", () => {
    const base = { enabled: true, title: "Head of security" };
    const one = applyNukoBotChainUpdate(base, { addProject: app });
    expect(one).toEqual({ ...base, projects: [app] });
    expect(applyNukoBotChainUpdate(one, { addProject: app })).toEqual(one);
    const two = applyNukoBotChainUpdate(one, { addProject: infra });
    expect(applyNukoBotChainUpdate(two, { removeProject: project("server", "app") })).toEqual(two);
    expect(applyNukoBotChainUpdate(one, { removeProject: app })).toEqual(base);

    const full = Array.from({ length: NUKO_BOT_PROJECTS_MAX }, (_, i) =>
      project("laptop", `p${i}`),
    );
    const capped = [
      { id: "ada", name: "Ada", lineage: { parentThreadId: null }, botConfig: { projects: full } },
    ];
    expect(
      nukoBotChainRefusal({ botId: "ada", update: { addProject: infra }, bots: capped }),
    ).toMatch(/Remove one first/u);
    expect(
      nukoBotChainRefusal({ botId: "ada", update: { addProject: full[0]! }, bots: capped }),
    ).toBeNull();

    const bots = [
      { id: "ada", botConfig: { projects: [app] } },
      { id: "bea", botConfig: { projects: [infra, app] } },
      { id: "cal", botConfig: {} },
      { id: "dan", botConfig: null },
    ];
    expect(nukoBotsLookingAfter(bots, [app]).map((b) => b.id)).toEqual(["ada", "bea"]);
    expect(nukoBotsLookingAfter(bots, [project("laptop", "gone"), infra]).map((b) => b.id)).toEqual(
      ["bea"],
    );
  });

  it("filters add/home project pickers by machine, query, listed state, and picker limit", () => {
    const machines = [
      { environmentId: "laptop", label: "Laptop" },
      { environmentId: "server", label: "Home-Server" },
    ];
    const projects = [
      { environmentId: "laptop", id: "app", title: "acme/app" },
      { environmentId: "laptop", id: "web", title: "acme/web" },
      { environmentId: "server", id: "infra", title: "acme/infra" },
      { environmentId: "offline", id: "old", title: "acme/old" },
      { environmentId: "laptop", id: "scratch", title: "No project", isScratch: true as const },
      {
        environmentId: "laptop",
        id: "done",
        title: "acme/done",
        archivedAt: "2026-11-01T00:00:00Z",
      },
    ];
    const titles = (query: string) =>
      nukoProjectChoices({ projects, listed: [app], machines, query }).choices.map(
        (c) => c.project.title,
      );
    expect(titles("")).toEqual(["acme/infra", "acme/web"]);
    expect(titles("home-server")).toEqual(["acme/infra"]);
    expect(titles("acme web")).toEqual(["acme/web"]);

    expect(
      nukoHomeProjectChoices({
        projects,
        environmentId: "laptop",
        home: undefined,
        query: "",
      }).choices.map((c) => c.project.title),
    ).toEqual(["acme/app", "acme/web"]);
    expect(
      nukoHomeProjectChoices({
        projects,
        environmentId: "laptop",
        home: app,
        query: "",
      }).choices.map((c) => c.project.title),
    ).toEqual(["acme/web"]);
    expect(nukoHomeProjectOptions(projects, "laptop").map((p) => p.id)).toEqual(["app", "web"]);

    const many = Array.from({ length: NUKO_PROJECT_PICKER_LIMIT + 3 }, (_, i) => ({
      environmentId: "laptop",
      id: `p${i}`,
      title: `p${i}`,
    }));
    const picked = nukoProjectChoices({ projects: many, listed: [], machines, query: "" });
    expect([picked.choices.length, picked.more]).toEqual([NUKO_PROJECT_PICKER_LIMIT, 3]);
  });
});
