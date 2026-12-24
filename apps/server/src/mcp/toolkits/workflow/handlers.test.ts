import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type MilestoneEvent,
  ProviderInstanceId,
  ThreadId,
  type WorkflowHook,
  type WorkflowRun,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../../../bots/BotService.ts";
import { makeOrchestration, provideBots } from "../../../bots/BotTestkit.ts";
import * as ServerConfig from "../../../config.ts";
import * as MilestoneHub from "../../../milestones/MilestoneHub.ts";
import { wait, workflow } from "../../../workflows/workflow.ts";
import { WorkflowAgents } from "../../../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../../workflows/WorkflowEngine.ts";
import { unavailable, WorkflowForge } from "../../../workflows/WorkflowForge.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./handlers.ts";
import { WorkflowToolkit } from "./tools.ts";

const fullAccess = { sessionId: "session-1", label: "t3 CLI", access: "full-access" } as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

// nuko: the workflow handlers read BotService; an empty one stands in where no Bot starts a run.
const layerUnusedBotService = Layer.succeed(
  BotService.BotService,
  BotService.BotService.of({} as BotService.BotService["Service"]),
);

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
  layerBots = layerUnusedBotService,
) =>
  McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:workflow"),
          requestNamespace: "client:workflow",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
        layerBots,
      ),
    ),
  );

type WorkflowCallInput = { readonly [key: string]: Schema.Json };

const makeRun = (runId: string): WorkflowRun => ({
  runId,
  workflow: "review",
  version: 1,
  title: runId,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: "2026-11-20T00:00:00.000Z",
});

const emptyRun = { run: makeRun("run-1"), steps: [], references: [], questions: [] };
const call = (input: WorkflowCallInput) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("t3_workflow", input).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const changes: ReadonlyArray<WorkflowCallInput> = [
  { action: "start", workflow: "release", idempotencyKey: "trial" },
  { action: "signal", runId: "run-1", wait: "review", value: { choice: "yes" } },
  { action: "resume", runId: "run-1" },
  { action: "cancel", runId: "run-1" },
  { action: "withdraw", runId: "run-1", wait: "review" },
  { action: "store_set", key: "switch", value: true },
  { action: "store_delete", key: "switch" },
];

it.effect("a caller below the broadest mode reads runs but does not start or change them", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const reach = (name: string) => () => Effect.sync(() => void reached.push(name));
    const results = yield* Effect.forEach(
      [...changes, { action: "list" as const }, { action: "questions" as const }],
      call,
    ).pipe(
      Effect.provide(
        handlersWith(
          {
            start: () => Effect.sync(() => (reached.push("start"), { runId: "run-1" })),
            signal: () => Effect.sync(() => (reached.push("signal"), "delivered" as const)),
            resume: reach("resume"),
            cancel: reach("cancel"),
            withdraw: () => Effect.sync(() => (reached.push("withdraw"), "withdrawn" as const)),
            storeSet: reach("storeSet"),
            storeDelete: reach("storeDelete"),
            list: () => Effect.succeed([]),
            questions: Effect.succeed([]),
          },
          { client: supervised },
        ),
      ),
    );
    for (const result of results.slice(0, changes.length)) {
      expect(result).toMatchObject({ code: "capability_denied" });
    }
    expect(reached).toEqual([]);
    expect(results.slice(changes.length)).toEqual([{ runs: [] }, { questions: [] }]);
  }),
);

it.effect("hook paths go only to a caller at the broadest mode", () =>
  Effect.gen(function* () {
    const hooks: ReadonlyArray<WorkflowHook> = [
      { workflow: "release", name: "push", path: "/api/hooks/wf-release.push/token" },
    ];
    const read = (client: McpInvocationContext.McpClientCaller) =>
      call({ action: "hooks" }).pipe(
        Effect.provide(handlersWith({ hooks: Effect.succeed(hooks) }, { client })),
      );
    expect(yield* read(fullAccess)).toEqual({ hooks });
    const refused = yield* read(supervised);
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(refused)).not.toContain("token");
  }),
);

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start: WorkflowCallInput = {
      action: "start",
      workflow: "release",
      idempotencyKey: "trial",
    };
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) => Effect.sync(() => (started.push(name), { runId: "run-1" })),
      get: () => Effect.succeed(emptyRun),
    };
    const narrowedTo = (runtimeMode: "auto" | "approval-required") => ({
      runtimeModeCeiling: "auto" as const,
      client: { ...fullAccess, narrowedTo: { runtimeMode, interactionMode: "default" as const } },
    });
    expect(
      yield* call(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual(emptyRun);
    expect(started).toEqual(["release"]);
    expect(
      yield* call(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect(
  "the server refuses a thread's call, so no answer sent through the tool lacks a client",
  () =>
    Effect.gen(function* () {
      const named: Array<string | undefined> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "client:workflow",
        thread: undefined,
        client: fullAccess,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      };
      const thread = {
        threadId: ThreadId.make("thread:triage"),
        providerSessionId: "provider:triage",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const answer = (invocation: McpInvocationContext.McpInvocationScope) =>
          server
            .callTool({
              name: "t3_workflow",
              arguments: {
                action: "signal",
                runId: "run-1",
                wait: "review",
                value: { choice: "Yes" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(
                McpSchema.McpServerClient,
                McpSchema.McpServerClient.of({
                  clientId: 1,
                  protocolVersion: "2025-06-18",
                  clientCapabilities: {},
                  clientInfo: { name: "workflow-test", version: "1" },
                  initializePayload: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "workflow-test", version: "1" },
                  },
                  getClient: Effect.die("unused"),
                }),
              ),
            );
        // A full-access thread with every capability, and with or without a client beside it.
        const refusals = yield* Effect.forEach(
          [
            { ...scope, client: undefined, thread },
            { ...scope, thread },
          ],
          (invocation) => answer(invocation).pipe(Effect.flip),
        );
        const sent = yield* answer(scope);
        return { refusals: refusals.map((error) => error.message), sent: sent.isError };
      }).pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(
              Layer.succeed(
                Workflows.Workflows,
                Workflows.Workflows.of({
                  ...Workflows.disabled,
                  signal: (_address, _value, options) =>
                    Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
                }),
              ),
            ),
            Layer.provide(layerUnusedBotService), // nuko:
          ),
        ),
      );
      expect(result.refusals).toEqual([
        "Tool 't3_workflow' not found",
        "Tool 't3_workflow' not found",
      ]);
      expect(result.sent).toBe(false);
      expect(named).toEqual(["t3 CLI"]);
    }),
);

it.effect("a paged list asks for one run more than its limit to say whether more follow", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const runs = ["r1", "r2", "r3"].map(makeRun);
    const workflows = {
      list: (filter?: { readonly limit?: number }) =>
        Effect.sync(() => (asked.push(filter), runs.slice(0, filter?.limit))),
    };
    const listed = (input: WorkflowCallInput) =>
      call({ action: "list", ...input }).pipe(Effect.provide(handlersWith(workflows)));
    expect(yield* listed({ limit: 2 })).toEqual({ runs: runs.slice(0, 2), more: true });
    expect(yield* listed({ limit: 3, before: "r0" })).toEqual({ runs, more: false });
    expect(yield* listed({})).toEqual({ runs });
    expect(asked).toEqual([{ limit: 3 }, { limit: 4, before: "r0" }, {}]);
  }),
);

const layerEngine = WorkflowEngine.layer([
  workflow("instant", { version: 1, payload: Schema.Struct({}) }, () => Effect.void),
  workflow("gated", { version: 1, payload: Schema.Struct({}) }, () =>
    Effect.asVoid(wait("go", { returns: Schema.String })),
  ),
]).pipe(
  Layer.provide(Layer.succeed(WorkflowAgents, WorkflowAgents.of({} as WorkflowAgents["Service"]))),
  Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
  Layer.provideMerge(MilestoneHub.layer),
);

const botStarting = () => {
  const orchestration = makeOrchestration();
  const thread = orchestration.addThread("thread:bot", {
    botConfig: { enabled: true, muteChildren: false },
  });
  const use = <A, E>(
    test: (bot: {
      readonly bots: BotService.BotService["Service"];
      readonly workflows: Workflows.Workflows["Service"];
      readonly ended: Effect.Effect<MilestoneEvent>;
      readonly start: (
        workflow: string,
        through?: Partial<Workflows.Workflows["Service"]>,
      ) => Effect.Effect<unknown>;
    }) => Effect.Effect<A, E, ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path>,
  ) =>
    Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const workflows = yield* Workflows.Workflows;
      const heard = yield* Queue.unbounded<MilestoneEvent>();
      const events = yield* (yield* MilestoneHub.MilestoneHub).subscribe({
        types: ["workflow.run_ended"],
      });
      yield* events.pipe(
        Stream.runForEach((event) =>
          bots.handleMilestone(event).pipe(Effect.andThen(Queue.offer(heard, event))),
        ),
        Effect.forkScoped,
      );
      return yield* test({
        bots,
        workflows,
        ended: Queue.take(heard),
        start: (name, through = {}) =>
          call({ action: "start", workflow: name, input: {}, idempotencyKey: "once" }).pipe(
            Effect.provide(
              handlersWith(
                { ...workflows, ...through },
                {
                  client: undefined,
                  thread: {
                    threadId: thread.id,
                    providerSessionId: "provider:bot",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    bot: true,
                  },
                },
                Layer.succeed(BotService.BotService, bots),
              ),
            ),
            Effect.orDie,
          ),
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(layerEngine),
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      provideBots(orchestration),
    );
  return { threadId: thread.id, sent: orchestration.sent, use };
};

it.effect("a Bot is woken once by a workflow that ends before its watch is saved", () => {
  const { threadId, sent, use } = botStarting();
  return use(({ bots, workflows, ended, start }) =>
    Effect.gen(function* () {
      let end: MilestoneEvent | undefined;
      const result = yield* start("instant", {
        start: (...input) =>
          workflows.start(...input).pipe(
            Effect.tap(() =>
              Effect.map(ended, (event) => {
                end = event;
              }),
            ),
          ),
      });
      expect(result).toMatchObject({ run: { status: "completed" } });
      expect(sent.map((message) => [message.threadId, message.commandId])).toEqual([
        [threadId, `bot-wake:${end!.id}:${threadId}`],
      ]);
      expect(yield* bots.watches(threadId)).toEqual([]);

      yield* bots.handleMilestone(end!);
      yield* start("instant");
      expect(sent).toHaveLength(1);
      expect(yield* bots.watches(threadId)).toEqual([]);
    }),
  );
});

it.effect("a Bot is woken once by a workflow that ends after its watch is saved", () => {
  const { threadId, sent, use } = botStarting();
  return use(({ bots, workflows, ended, start }) =>
    Effect.gen(function* () {
      const result = yield* start("gated");
      expect(result).not.toHaveProperty("note");
      expect(sent).toEqual([]);
      const [watch] = yield* bots.watches(threadId);
      const runId = watch !== undefined && "workflowRunId" in watch ? watch.workflowRunId : "";
      yield* workflows.signal({ runId, wait: "go" }, "yes", { id: "go" });
      yield* ended;
      yield* start("gated");
      expect(sent.map((message) => message.threadId)).toEqual([threadId]);
      expect(yield* bots.watches(threadId)).toEqual([]);
    }),
  );
});

it.effect("a Bot whose watch cannot be saved is told that the run will not wake it", () => {
  const { threadId, sent, use } = botStarting();
  return use(({ bots, ended, start }) =>
    Effect.gen(function* () {
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      yield* (yield* FileSystem.FileSystem).makeDirectory(
        path.join(baseDir, "bots", "watches.json.tmp"),
        { recursive: true },
      );
      expect(yield* start("instant")).toMatchObject({
        run: { workflow: "instant" },
        note: expect.stringContaining("you will not be woken"),
      });
      yield* ended;
      expect(yield* bots.watches(threadId)).toEqual([]);
      expect(sent).toEqual([]);
    }),
  );
});
