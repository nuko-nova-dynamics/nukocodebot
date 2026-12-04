import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { NukoRestartPause } from "../restartPause.ts";
import { nukoBotWaitAction } from "./tool.ts";
import * as WaitService from "./WaitService.ts";

const botA = ThreadId.make("bot-waits-a");
const botB = ThreadId.make("bot-waits-b");
const projectId = ProjectId.make("proj-waits");

const makeWorld = (options?: { readonly byJulio?: boolean }) => {
  const sentWakes: Array<{
    readonly threadId: ThreadId;
    readonly messageId: string;
    readonly text: string;
  }> = [];
  const deliveredIds = new Set<string>();
  const state = {
    httpStatus: 200,
    httpBody: "deploying...",
    httpTruncated: false,
    fileExists: false,
    fileSha: null as string | null,
    procRunning: true,
    botBBusy: true,
    botBusyFail: false,
    restartPaused: false,
    failSend: false,
    failFindThread: false,
  };

  const botRow = {
    id: botA,
    projectId,
    lineage: { parentThreadId: null },
    botConfig: { avatar: "fox" },
    deletedAt: null,
    archivedAt: null,
  };

  const botBRow = {
    id: botB,
    projectId,
    lineage: { parentThreadId: null },
    botConfig: { avatar: "bear" },
    deletedAt: null,
    archivedAt: null,
  };

  const layer = Layer.mergeAll(
    Layer.mock(BotService.BotService)({
      isBot: (id) => Effect.succeed(id === botA || id === botB),
    }),
    Layer.mock(ProjectionStoreV2)({
      findThread: (id) =>
        Effect.suspend(() =>
          state.failFindThread
            ? Effect.fail("transient sql read error" as never)
            : Effect.succeed(
                id === botA ? (botRow as never) : id === botB ? (botBRow as never) : null,
              ),
        ),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ activeRunId: "run-1" } as never),
      sendToThread: (input) =>
        Effect.suspend(() => {
          if (state.failSend) return Effect.fail("send failed" as never);
          sentWakes.push({
            threadId: input.threadId,
            messageId: String(input.messageId),
            text: input.text,
          });
          deliveredIds.add(String(input.messageId));
          return Effect.void as never;
        }),
      getThreadRecords: (threadId, _sections, opts) => {
        if (opts?.messageIds !== undefined) {
          const found = opts.messageIds
            .filter((id) => deliveredIds.has(String(id)))
            .map((id) => ({ id }));
          return Effect.succeed({ messages: found } as never);
        }
        if (threadId === botA) {
          const startedAt = DateTime.makeUnsafe(0);
          return Effect.succeed({
            runs: [
              {
                id: "run-1",
                ordinal: 1,
                status: "running",
                startedAt,
                completedAt: null,
              },
            ],
            messages: [
              {
                id: "msg-julio-1",
                threadId: botA,
                role: "user",
                runId: "run-1",
                text: "Wait for this",
                createdBy: options?.byJulio === false ? "agent" : "user",
                creationSource: options?.byJulio === false ? "server" : "web",
                createdAt: startedAt,
                streaming: false,
              },
            ],
            turnItems: [
              {
                type: "user_message",
                ordinal: 1,
                inputIntent: "turn_start",
                messageId: "msg-julio-1",
              },
            ],
          } as never);
        }
        return Effect.succeed({ runs: [], messages: [] } as never);
      },
    }),
    Layer.mock(ServerConfig.ServerConfig)({
      secretsDir: "/tmp/nuko-test-secrets",
    } as never),
    Layer.succeed(McpInvocationContext.McpInvocationContext)({
      thread: { threadId: botA, bot: true, subagent: false },
    } as never),
    Layer.succeed(NukoRestartPause)(Effect.sync(() => state.restartPaused)),
    Layer.succeed(WaitService.WaitProbes)({
      httpGet: () =>
        Effect.succeed({
          status: state.httpStatus,
          etag: null,
          lastModified: null,
          body: state.httpBody,
          truncated: state.httpTruncated,
        }),
      probeFile: (path) =>
        Effect.succeed({
          path,
          exists: state.fileExists,
          size: state.fileExists ? 42 : null,
          mtimeMs: state.fileExists ? 1_000 : null,
          sha256: state.fileExists ? state.fileSha : null,
        }),
      isProcessRunning: () => Effect.sync(() => state.procRunning),
      isBotBusy: () =>
        Effect.suspend(() =>
          state.botBusyFail
            ? Effect.fail(new WaitService.WaitProbeError({ message: "db busy" }))
            : Effect.succeed(state.botBBusy),
        ),
    }),
  );

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | WaitService.WaitService
      | BotService.BotService
      | ThreadManagementService.ThreadManagementService
      | ServerConfig.ServerConfig
      | McpInvocationContext.McpInvocationContext
      | SqlClient.SqlClient
    >,
  ) =>
    effect.pipe(
      Effect.provide(
        WaitService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    );

  return { state, sentWakes, run };
};

it.effect(
  "url_missing requires sawText before matching and url_contains matches on appearance",
  () => {
    const world = makeWorld({ byJulio: true });
    return world.run(
      Effect.gen(function* () {
        const waits = yield* WaitService.WaitService;
        yield* TestClock.adjust("1 second");
        world.state.httpBody = "status: healthy";
        const missingRes = yield* nukoBotWaitAction({
          action: "create",
          condition: {
            type: "url_missing",
            url: "https://example.com/status",
            text: "maintenance",
          },
          label: "Maintenance ends",
          onMatch: "Tell Julio maintenance is over.",
        });
        assert.strictEqual(missingRes.waits[0]?.setBy, "julio");

        // Poll 1: "maintenance" has never been seen yet -> must NOT false-trigger.
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        // Poll 2: "maintenance" appears -> records sawText: true, still armed.
        world.state.httpBody = "status: maintenance";
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        // Truncated response missing text must NOT false-trigger url_missing.
        world.state.httpBody = "status: healthy";
        world.state.httpTruncated = true;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        // Transient findThread failure while delivering wake must retry instead of dropping.
        world.state.httpTruncated = false;
        world.state.failFindThread = true;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        world.state.failFindThread = false;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 1);
        assert.include(world.sentWakes[0]!.text, "Maintenance ends");
        assert.include(world.sentWakes[0]!.text, "set by julio");

        // Poll 4: settled wait never fires again.
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 1);

        // url_contains matches immediately when text appears.
        world.state.httpBody = "build pending";
        yield* nukoBotWaitAction({
          action: "create",
          condition: { type: "url_contains", url: "https://example.com/build", text: "RELEASED" },
          label: "Release live",
          onMatch: "Announce release.",
        });
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 1);

        world.state.httpBody = "build RELEASED v2";
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 2);
        assert.include(world.sentWakes[1]!.text, "Release live");
      }),
    );
  },
);

it.effect(
  "bot_idle requires sawBusy, process_gone fires when pid exits, and wake retries idempotently",
  () => {
    const world = makeWorld({ byJulio: false });
    return world.run(
      Effect.gen(function* () {
        const waits = yield* WaitService.WaitService;
        world.state.botBBusy = false;
        const res = yield* nukoBotWaitAction({
          action: "create",
          condition: { type: "bot_idle", targetBotThreadId: botB },
          label: "Wait for Bot B",
          onMatch: "Check Bot B's summary.",
        });
        assert.strictEqual(res.waits[0]?.setBy, "bot");

        // Bot B hasn't been seen busy yet -> stays armed.
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        // Bot B becomes busy -> records sawBusy.
        world.state.botBBusy = true;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        // Bot B finishes, first wake send fails -> stays pending and retries on next poll.
        world.state.botBBusy = false;
        world.state.failSend = true;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 0);

        world.state.failSend = false;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 1);
        assert.include(world.sentWakes[0]!.text, "Wait for Bot B");

        // process_gone fires once pid is gone.
        yield* nukoBotWaitAction({
          action: "create",
          condition: { type: "process_gone", pid: 42424 },
          label: "Migration process exits",
          onMatch: "Verify migration.",
        });
        world.state.procRunning = true;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 1);

        world.state.procRunning = false;
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 2);
      }),
    );
  },
);

it.effect(
  "enforces SSRF checks, refused credential paths, max 10 armed waits, cancel, and expiry",
  () => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const waits = yield* WaitService.WaitService;

        // SSRF blocked.
        const ssrf = yield* Effect.flip(
          nukoBotWaitAction({
            action: "create",
            condition: { type: "url_contains", url: "http://169.254.169.254/latest/", text: "ami" },
            label: "Metadata",
            onMatch: "Read metadata",
          }),
        );
        assert.strictEqual(ssrf.code, "invalid_request");

        // Credential path blocked.
        const cred = yield* Effect.flip(
          nukoBotWaitAction({
            action: "create",
            condition: { type: "file_exists", path: "~/.ssh/id_rsa" },
            label: "SSH key",
            onMatch: "Inspect",
          }),
        );
        assert.strictEqual(cred.code, "invalid_request");

        // Create 10 waits (max cap); 11th rejected.
        let firstId = "";
        for (let i = 0; i < 10; i++) {
          const created = yield* nukoBotWaitAction({
            action: "create",
            condition: { type: "process_running", pid: 1000 + i },
            label: `Wait ${i}`,
            onMatch: "Notify",
            ttlMinutes: 5,
            notifyOnExpiry: i === 0,
          });
          if (i === 0) firstId = created.waitId!;
        }
        const capErr = yield* Effect.flip(
          nukoBotWaitAction({
            action: "create",
            condition: { type: "process_running", pid: 2000 },
            label: "Wait 11",
            onMatch: "Notify",
          }),
        );
        assert.include(capErr.message, "At most 10");

        // Cancel frees a slot.
        yield* nukoBotWaitAction({ action: "cancel", waitId: firstId });
        const createdAfterCancel = yield* nukoBotWaitAction({
          action: "create",
          condition: { type: "process_running", pid: 2001 },
          label: "Wait expiring",
          onMatch: "Check why it expired",
          ttlMinutes: 1,
          notifyOnExpiry: true,
        });
        assert.isDefined(createdAfterCancel.waitId);

        // Advance past TTL: wait with notifyOnExpiry wakes, others expire silently.
        world.state.procRunning = false;
        yield* TestClock.adjust("10 minutes");
        yield* waits.pollDue();
        assert.lengthOf(world.sentWakes, 1);
        assert.include(world.sentWakes[0]!.text, "Condition wait expired");
        assert.include(world.sentWakes[0]!.text, "Wait expiring");
      }),
    );
  },
);
