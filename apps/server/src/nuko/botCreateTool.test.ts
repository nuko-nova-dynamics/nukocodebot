import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import * as BotService from "../bots/BotService.ts";
import { makeOrchestration, model, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import { nukoBotCreateAction, nukoIsJulioMessage } from "./botCreateTool.ts";
import * as NukoBotTools from "./botTools/service.ts";
import { NukoBotToolsService } from "./botTools/tag.ts";
import { NOTIFICATION, nukoTestBotRun } from "./testing/botRun.ts";

describe("t3_bot_create", () => {
  it("counts only a message Julio typed as one that may create a Bot", () => {
    expect(nukoIsJulioMessage({ createdBy: "user", creationSource: "web" })).toBe(true);
    expect(nukoIsJulioMessage({ createdBy: "user", creationSource: "mobile" })).toBe(true);
    expect(nukoIsJulioMessage({ createdBy: "agent", creationSource: "web" })).toBe(false);
    expect(
      nukoIsJulioMessage({
        createdBy: "user",
        creationSource: "web",
        senderThreadId: ThreadId.make("bot-ada"),
      }),
    ).toBe(false);
  });

  it.effect("does not count a new Bot's generated first message as Julio's", () => {
    const orchestration = makeOrchestration();
    const firstMessages: Array<Parameters<typeof nukoIsJulioMessage>[0]> = [];
    // The launch stamps the thread's createdBy and creationSource on its first message.
    const recordingLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.sync(() => {
          orchestration.addThread(input.threadId!, { botConfig: input.botConfig ?? null });
          if (input.initialMessage !== undefined) {
            firstMessages.push({
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            });
          }
          return { threadId: input.threadId! } as ThreadLaunchService.ThreadLaunchResult;
        }),
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.create({
        title: "Ada",
        instructions: "Look after acme/web.",
        modelSelection: model,
      });
      const source = orchestration.addThread("thread:source");
      yield* bots.start({ threadId: source.id });
      assert.strictEqual(firstMessages.length, 2);
      for (const message of firstMessages) assert.isFalse(nukoIsJulioMessage(message));
    }).pipe(
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, recordingLaunch) }),
    );
  });

  // nuko: a Bot can be born with a home project on this machine.
  it.effect("gives the new Bot the home project Julio named, and refuses an unknown one", () => {
    const here = EnvironmentId.make("env:here");
    const chiefId = ThreadId.make("bot-chief");
    const orchestration = makeOrchestration();
    const chief = orchestration.addThread(chiefId, {
      botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
      activeRunId: RunId.make("run-julio"),
    });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed((threadId === chiefId ? chief : null) as never),
      getThreadRecords: () =>
        Effect.succeed(nukoTestBotRun({ threadId: chiefId, runId: "run-julio" })),
    });
    const projects = Layer.mock(Project.ProjectService)({
      getById: (projectId) =>
        Effect.succeed(
          projectId === ProjectId.make("project:mwa") ? Option.some({} as never) : Option.none(),
        ),
    });
    const create = (homeProjectId?: string) =>
      nukoBotCreateAction({
        name: "MWA",
        job: "Look after the Miami Web AI repos.",
        mustNot: "Change files itself.",
        tools: "Read access to the repos.",
        ...(homeProjectId === undefined ? {} : { homeProjectId: ProjectId.make(homeProjectId) }),
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: here,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
          requestNamespace: "create-test",
          client: undefined,
          thread: {
            threadId: chiefId,
            providerSessionId: "provider-chief",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            bot: true,
          },
        }),
      );
    return Effect.gen(function* () {
      const homed = yield* create("project:mwa");
      assert.deepStrictEqual(orchestration.threads.get(homed.threadId)?.botConfig?.homeProject, {
        environmentId: here,
        projectId: ProjectId.make("project:mwa"),
      });
      const plain = yield* create();
      assert.isUndefined(orchestration.threads.get(plain.threadId)?.botConfig?.homeProject);
      // Julio gave the name, so the new Bot keeps it.
      assert.strictEqual(orchestration.threads.get(plain.threadId)?.botConfig?.named, true);
      const refused = yield* Effect.flip(create("project:gone"));
      assert.include(refused.message, "No project project:gone");
    }).pipe(
      Effect.provide(projects),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  });
  // nuko: regression: every message in the run was Julio's, so his steer into a notification's
  // run passed as his turn.
  it.effect("refuses to create a Bot in a notification's run Julio steered", () => {
    const chiefId = ThreadId.make("bot-chief");
    const orchestration = makeOrchestration();
    const chief = orchestration.addThread(chiefId, {
      botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
      activeRunId: RunId.make("run-notified"),
    });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed((threadId === chiefId ? chief : null) as never),
      getThreadRecords: () =>
        Effect.succeed(
          nukoTestBotRun({
            threadId: chiefId,
            runId: "run-notified",
            start: NOTIFICATION,
            steer: { text: "Make a Bot for the repos." },
          }),
        ),
    });
    return Effect.gen(function* () {
      const refused = yield* Effect.flip(
        nukoBotCreateAction({
          name: "MWA",
          job: "Look after the Miami Web AI repos.",
          mustNot: "Change files itself.",
          tools: "Read access to the repos.",
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:here"),
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
            requestNamespace: "create-test",
            client: undefined,
            thread: {
              threadId: chiefId,
              providerSessionId: "provider-chief",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              bot: true,
            },
          }),
        ),
      );
      assert.include(refused.message, "Only a turn Julio's own message started");
    }).pipe(
      Effect.provide(Layer.mock(Project.ProjectService)({})),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  });

  const here = EnvironmentId.make("env:here");
  const chiefId = ThreadId.make("bot-chief");
  const createAsChief = (input: Parameters<typeof nukoBotCreateAction>[0]) =>
    nukoBotCreateAction(input).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: here,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "create-test",
        client: undefined,
        thread: {
          threadId: chiefId,
          providerSessionId: "provider-chief",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
    );

  // A chief and a home project acme/app with a deploy skill and a linear server in .mcp.json.
  const withApp = <A, E, R>(
    run: (
      appId: ProjectId,
      orchestration: ReturnType<typeof makeOrchestration>,
    ) => Effect.Effect<A, E, R>,
  ) => {
    const orchestration = makeOrchestration();
    const chief = orchestration.addThread(chiefId, {
      botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
      activeRunId: RunId.make("run-julio"),
    });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed((threadId === chiefId ? chief : null) as never),
      getThreadRecords: () =>
        Effect.succeed(nukoTestBotRun({ threadId: chiefId, runId: "run-julio" })),
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nuko-create-home-" });
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nuko-create-app-" });
      yield* fileSystem.makeDirectory(`${root}/.claude/skills/deploy`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${root}/.claude/skills/deploy/SKILL.md`,
        "---\nname: deploy\ndescription: Ship it.\n---\nShip it.\n",
      );
      yield* fileSystem.writeFileString(
        `${root}/.mcp.json`,
        JSON.stringify({
          mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
        }),
      );
      const appId = ProjectId.make("project:app");
      const toolsLayer = NukoBotTools.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: (projectId) =>
                Effect.succeed(
                  projectId === appId
                    ? Option.some({ projectId, title: "acme/app", workspaceRoot: root } as never)
                    : Option.none(),
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                { instanceId: model.instanceId, driver: "claudeAgent", skills: [] },
              ] as never),
            }),
          ),
        ),
      );
      const projects = Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeed(projectId === appId ? Option.some({} as never) : Option.none()),
      });
      return yield* run(appId, orchestration).pipe(
        Effect.provide(Layer.merge(toolsLayer, projects)),
        Effect.provideService(HostProcess.Environment, { HOME: home }),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    }).pipe(
      Effect.scoped,
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  };

  it.effect("tells the creating Bot the new Bot's tools with the statuses its page shows", () =>
    withApp((appId, orchestration) =>
      Effect.gen(function* () {
        const created = yield* createAsChief({
          name: "Shipper",
          job: "Ship acme/app.",
          mustNot: "Change files itself.",
          tools: "Linear.",
          homeProjectId: appId,
          secrets: ["LINEAR_TOKEN"],
        });
        const page = yield* (yield* NukoBotToolsService).inspect({ threadId: created.threadId });
        // What the creating Bot reads is what the new Bot's page shows.
        assert.deepStrictEqual(created.checks, page.checks);
        assert.deepStrictEqual(
          created.checks?.map((check) => [check.name, check.status, check.homeProject ?? false]),
          [
            ["LINEAR_TOKEN", "missing", false],
            ["deploy", "ready", true],
          ],
        );
        // The project's server is offered, not given.
        assert.deepStrictEqual(created.offered, ["linear"]);
        assert.isUndefined(
          orchestration.threads.get(created.threadId)?.botConfig?.tools?.mcpServers,
        );
        // Its first message is asked to name what needs Julio.
        assert.include(
          orchestration.launched.find((entry) => entry.threadId === created.threadId)?.text,
          "Skills & tools on your page",
        );
      }),
    ),
  );

  it.effect("saves a server named from the wrong source from the one place that has it", () =>
    withApp((appId, orchestration) =>
      Effect.gen(function* () {
        const created = yield* createAsChief({
          name: "Shipper",
          job: "Ship acme/app.",
          mustNot: "Change files itself.",
          tools: "Linear.",
          homeProjectId: appId,
          skills: [{ name: "deploy", from: "machine" }],
          mcpServers: [{ name: "linear", from: "machine" }],
        });
        // deploy is only in its home project, which gives it to the Bot without a pick.
        assert.isUndefined(orchestration.threads.get(created.threadId)?.botConfig?.tools?.skills);
        const deploy = created.checks?.find((check) => check.name === "deploy");
        assert.strictEqual(deploy?.homeProject, true);
        // The check says where it is and that it is not saved, never that it was saved.
        assert.include(
          deploy?.detail,
          "It is not in this machine; it is in project acme/app (projectId project:app), the Bot's home project. The Bot gets that project's skills without a pick, so it is not saved as one.",
        );
        assert.notInclude(deploy?.detail, "saved from there");
        const fromApp = {
          kind: "project",
          project: { environmentId: here, projectId: appId },
        } as const;
        assert.deepStrictEqual(
          orchestration.threads.get(created.threadId)?.botConfig?.tools?.mcpServers,
          [{ name: "linear", from: fromApp }],
        );
        const linear = created.checks?.find((check) => check.name === "linear");
        assert.strictEqual(linear?.status, "ready");
        assert.deepStrictEqual(linear?.from, fromApp);
        assert.include(
          linear?.detail,
          "It is not in this machine; it is in project acme/app (projectId project:app), so it is saved from there.",
        );
      }),
    ),
  );
});
