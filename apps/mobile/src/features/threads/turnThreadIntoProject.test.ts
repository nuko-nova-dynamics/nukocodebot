import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { buildHomeBots } from "../bots/homeBots";
import { canTurnThreadIntoProject } from "./turnThreadIntoProject";

const env = EnvironmentId.make("local");
const config = { environment: { capabilities: { threadProjectFromScratch: true } } };
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: "servers" }));
vi.mock("../../state/projects", () => ({
  environmentProjects: { projectAtom: () => "project" },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (key: string) => {
      if (key === "servers") return new Map([[env, config]]);
      if (key === "project") return { isScratch: true };
      throw new Error("Unexpected atom");
    },
  },
}));
vi.mock("../../state/session", () => ({}));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("expo-haptics", () => ({}));

it("offers promotion only on ordinary scratch threads in the generic search results", () => {
  const thread = makeThreadShellFixture({
    environmentId: env,
    id: ThreadId.make("ordinary"),
    worktreePath: "/scratch/folder",
  });
  const bot = makeThreadShellFixture({
    environmentId: env,
    worktreePath: thread.worktreePath,
    id: ThreadId.make("bot"),
    botConfig: { enabled: true, muteChildren: false },
  });
  const home = buildHomeBots({ threads: [thread, bot], environmentId: env, searching: true });
  expect(home.listedThreads).toEqual([thread, bot]);
  expect(home.listedThreads.filter(canTurnThreadIntoProject).map((row) => row.id)).toEqual([
    thread.id,
  ]);
});
