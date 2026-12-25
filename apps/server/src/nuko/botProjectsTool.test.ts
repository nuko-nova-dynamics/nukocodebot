import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import { makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { nukoBotProjectLookupAction } from "./botProjectsTool.ts";

const here = EnvironmentId.make("env-here");
const church = ProjectId.make("project:church");
const web = ProjectId.make("project:web");
const bot = (fields: Partial<ThreadBotConfig>) =>
  ({ enabled: true, muteChildren: false, ...fields }) as ThreadBotConfig;

// nuko: regression: the lookup read only listed projects, so a Bot whose project is its home
// project was never found and "who looks after this?" always answered nobody.
it.effect("finds the Bot whose home project it is, and says how each Bot looks after it", () => {
  const orchestration = makeOrchestration();
  const nico = orchestration.addThread("bot-nico", {
    title: "Nico",
    botConfig: bot({ chief: true }),
  });
  orchestration.addThread("bot-church", {
    title: "Example Church",
    botConfig: bot({ homeProject: { environmentId: here, projectId: church } }),
  });
  orchestration.addThread("bot-studio", {
    title: "Example Studio",
    botConfig: bot({ projects: [{ environmentId: here, projectId: web }] }),
  });
  return Effect.gen(function* () {
    const home = yield* nukoBotProjectLookupAction({ projectId: church });
    assert.deepStrictEqual(home.bots, [
      { threadId: ThreadId.make("bot-church"), name: "Example Church", as: "home" },
    ]);
    const listed = yield* nukoBotProjectLookupAction({ projectId: web });
    assert.deepStrictEqual(listed.bots, [
      { threadId: ThreadId.make("bot-studio"), name: "Example Studio", as: "listed" },
    ]);
    const elsewhere = yield* nukoBotProjectLookupAction({
      projectId: church,
      environmentId: EnvironmentId.make("env-other"),
    });
    assert.deepStrictEqual(elsewhere.bots, []);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: here,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 1,
      requestNamespace: "project-lookup-test",
      client: undefined,
      thread: {
        threadId: nico.id,
        providerSessionId: "provider-nico",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        bot: true,
      },
    }),
    provideBots(orchestration),
  );
});
