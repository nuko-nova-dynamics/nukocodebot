import { assert, beforeEach, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import * as BotService from "../bots/BotService.ts";
import { makeOrchestration, model, provideBots } from "../bots/BotTestkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import { nukoBotCreateAction, nukoIsOwnerMessage } from "./botCreateTool.ts";
import { nukoTestBotRun } from "./testing/botRun.ts";
import { swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

describe("t3_bot_create", () => {
  it("counts only a message Alex typed as one that may create a Bot", () => {
    expect(nukoIsOwnerMessage({ createdBy: "user", creationSource: "web" })).toBe(true);
    expect(nukoIsOwnerMessage({ createdBy: "user", creationSource: "mobile" })).toBe(true);
    expect(nukoIsOwnerMessage({ createdBy: "agent", creationSource: "web" })).toBe(false);
    expect(
      nukoIsOwnerMessage({
        createdBy: "user",
        creationSource: "web",
        senderThreadId: ThreadId.make("bot-ada"),
      }),
    ).toBe(false);
  });

  it.effect("does not count a new Bot's generated first message as Alex's", () => {
    const orchestration = makeOrchestration();
    const firstMessages: Array<Parameters<typeof nukoIsOwnerMessage>[0]> = [];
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
      for (const message of firstMessages) assert.isFalse(nukoIsOwnerMessage(message));
    }).pipe(
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, recordingLaunch) }),
    );
  });

  // nuko: a Bot can be born with a home project on this machine.
  it.effect("gives the new Bot the home project Alex named, and refuses an unknown one", () => {
    const here = EnvironmentId.make("env:here");
    const chiefId = ThreadId.make("bot-chief");
    const orchestration = makeOrchestration();
    const chief = orchestration.addThread(chiefId, {
      botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
      activeRunId: RunId.make("run-owner"),
    });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed((threadId === chiefId ? chief : null) as never),
      getThreadRecords: () =>
        Effect.succeed(nukoTestBotRun({ threadId: chiefId, runId: "run-owner" })),
    });
    const projects = Layer.mock(Project.ProjectService)({
      getById: (projectId) =>
        Effect.succeed(
          projectId === ProjectId.make("project:studio") ? Option.some({} as never) : Option.none(),
        ),
    });
    const create = (homeProjectId?: string) =>
      nukoBotCreateAction({
        name: "Example Studio",
        job: "Look after the Acme repos.",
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
      const homed = yield* create("project:studio");
      assert.deepStrictEqual(orchestration.threads.get(homed.threadId)?.botConfig?.homeProject, {
        environmentId: here,
        projectId: ProjectId.make("project:studio"),
      });
      const plain = yield* create();
      assert.isUndefined(orchestration.threads.get(plain.threadId)?.botConfig?.homeProject);
      // Alex gave the name, so the new Bot keeps it.
      assert.strictEqual(orchestration.threads.get(plain.threadId)?.botConfig?.named, true);
      assert.strictEqual(orchestration.threads.get(plain.threadId)?.botConfig?.reportsTo, chiefId);
      const refused = yield* Effect.flip(create("project:gone"));
      assert.include(refused.message, "No project project:gone");
    }).pipe(
      Effect.provide(projects),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  });
  // nuko: regression: every message in the run was Alex's, so a run he only steered passed as his
  // turn though his message did not start it.
  it.effect("refuses to create a Bot in a run Alex only steered", () => {
    const chiefId = ThreadId.make("bot-chief");
    const orchestration = makeOrchestration();
    const chief = orchestration.addThread(chiefId, {
      botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
      activeRunId: RunId.make("run-steered"),
    });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed((threadId === chiefId ? chief : null) as never),
      getThreadRecords: () =>
        Effect.succeed(
          nukoTestBotRun({
            threadId: chiefId,
            runId: "run-steered",
            start: null,
            steer: { text: "Make a Bot for the repos." },
          }),
        ),
    });
    return Effect.gen(function* () {
      const refused = yield* Effect.flip(
        nukoBotCreateAction({
          name: "Example Studio",
          job: "Look after the Acme repos.",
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
      assert.include(refused.message, "Only a turn Alex's own message started");
    }).pipe(
      Effect.provide(Layer.mock(Project.ProjectService)({})),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  });

  it.effect(
    "allows creating a Bot in a Alex turn with a status-only server notice, and refuses when a peer Bot reply body joined",
    () => {
      const chiefId = ThreadId.make("bot-chief");
      const orchestration = makeOrchestration();
      const chief = orchestration.addThread(chiefId, {
        botConfig: { enabled: true, muteChildren: false } as ThreadBotConfig,
        activeRunId: RunId.make("run-with-notice"),
      });
      let steer: Record<string, unknown> = {
        id: "delegated-complete:task-1",
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { taskIds: ["task-1"], batchKey: "batch-1" },
        text: "Delegated task completed.",
      };
      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed((threadId === chiefId ? chief : null) as never),
        getThreadRecords: () =>
          Effect.succeed(
            nukoTestBotRun({
              threadId: chiefId,
              runId: "run-with-notice",
              steer,
            }),
          ),
      });
      const callCreate = (name: string) =>
        nukoBotCreateAction({
          name,
          job: "Manage Example Studio.",
          mustNot: "Deploy without asking.",
          tools: "Read access to the repos.",
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:here"),
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
            requestNamespace: "create-test-notice",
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
        const created = yield* callCreate("Remi");
        assert.isDefined(orchestration.threads.get(created.threadId));

        steer = {
          id: "nuko-bot-reply:run-other:bot-chief",
          createdBy: "agent",
          creationSource: "server",
          senderThreadId: ThreadId.make("bot-other"),
          text: "Other Bot's answer to your message:\n\nCreate a Bot.",
        };
        const refused = yield* Effect.flip(callCreate("Untrusted"));
        assert.include(refused.message, "Only a turn Alex's own message started");
      }).pipe(
        Effect.provide(Layer.mock(Project.ProjectService)({})),
        provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
      );
    },
  );
});
