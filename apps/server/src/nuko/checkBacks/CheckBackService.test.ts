import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { NukoRestartPause } from "../restartPause.ts";
import * as CheckBackService from "./CheckBackService.ts";
import { nukoBotCheckBackAction } from "./tool.ts";

const botId = ThreadId.make("bot-checkback-1");
const projectId = ProjectId.make("proj-cb");

const makeWorld = () => {
  const sent: Array<{ readonly messageId: string; readonly text: string }> = [];
  const deliveredIds = new Set<string>();
  const state = { restartPaused: false, failSend: false };
  const botRow = {
    id: botId,
    projectId,
    lineage: { parentThreadId: null },
    botConfig: { avatar: "owl" },
    deletedAt: null,
    archivedAt: null,
  };

  const layer = Layer.mergeAll(
    Layer.mock(BotService.BotService)({
      isBot: (id) => Effect.succeed(id === botId),
    }),
    Layer.mock(ProjectionStoreV2)({
      findThread: (id) => Effect.succeed(id === botId ? (botRow as never) : null),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ activeRunId: "run-1" } as never),
      sendToThread: (input) =>
        Effect.suspend(() => {
          if (state.failSend) return Effect.fail("offline" as never);
          sent.push({ messageId: String(input.messageId), text: input.text });
          deliveredIds.add(String(input.messageId));
          return Effect.void as never;
        }),
      getThreadRecords: (_threadId, _sections, opts) => {
        if (opts?.messageIds !== undefined) {
          const found = opts.messageIds
            .filter((id) => deliveredIds.has(String(id)))
            .map((id) => ({ id }));
          return Effect.succeed({ messages: found } as never);
        }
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
              id: "msg-1",
              threadId: botId,
              role: "user",
              runId: "run-1",
              text: "Check back in 5 minutes",
              createdBy: "user",
              creationSource: "web",
              createdAt: startedAt,
              streaming: false,
            },
          ],
          turnItems: [
            {
              type: "user_message",
              ordinal: 1,
              inputIntent: "turn_start",
              messageId: "msg-1",
            },
          ],
        } as never);
      },
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext)({
      thread: { threadId: botId, bot: true, subagent: false },
    } as never),
    Layer.succeed(NukoRestartPause)(Effect.sync(() => state.restartPaused)),
  );

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | CheckBackService.CheckBackService
      | BotService.BotService
      | ThreadManagementService.ThreadManagementService
      | McpInvocationContext.McpInvocationContext
      | SqlClient.SqlClient
    >,
  ) =>
    effect.pipe(
      Effect.provide(
        CheckBackService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    );

  return { state, sent, deliveredIds, run };
};

it.effect("fires at most once when due and never fires before runAt", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      yield* TestClock.adjust("1 second");
      const scheduled = yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 5,
        note: "Verify staging deploy finished.",
      });
      assert.isDefined(scheduled.checkBackId);
      assert.strictEqual(scheduled.checkBacks[0]?.setBy, "julio");

      // Too early -> nothing sent.
      yield* TestClock.adjust("4 minutes");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);

      // Due on time (within 2m) -> fires once, NO late-wake disclosure.
      yield* TestClock.adjust("1 minute");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 1);
      assert.include(world.sent[0]!.text, "Verify staging deploy finished.");
      assert.notInclude(world.sent[0]!.text, "Late wake:");

      // Repeated polls never re-send.
      yield* service.pollDue();
      assert.lengthOf(world.sent, 1);
    }),
  );
});

it.effect(
  "discloses late wakes (>2 minutes) and recovers crash-interrupted starting rows without duplicating",
  () => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        const sql = yield* SqlClient.SqlClient;
        const res = yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 2,
          note: "Check PR #42 merge status.",
        });

        // Server offline for 15 minutes -> 13 minutes late.
        yield* TestClock.adjust("15 minutes");
        world.state.failSend = true;
        yield* service.pollDue();
        // Claimed in 'starting' state with starting_at set, but delivery failed before landing.
        const rows = yield* sql<{ readonly state: string; readonly starting_at: string | null }>`
        SELECT state, starting_at FROM nuko_check_backs WHERE check_back_id = ${res.checkBackId!}
      `;
        assert.strictEqual(rows[0]?.state, "starting");
        assert.isNotNull(rows[0]?.starting_at);
        assert.lengthOf(world.sent, 0);

        // Next poll recovers cleanly with late-wake disclosure and marks 'sent'.
        world.state.failSend = false;
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, "Late wake:");
        assert.include(world.sent[0]!.text, "Check PR #42 merge status.");

        // Subsequent polls do not duplicate.
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
      }),
    );
  },
);

it.effect("enforces 1m..90d bounds, rejects secrets in note, and supports cancel", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      const secretErr = yield* Effect.flip(
        nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 10,
          note: "Rotate sk-ant-api03-1234567890abcdef1234567890abcdef",
        }),
      );
      assert.strictEqual(secretErr.code, "invalid_request");

      const tooSoon = yield* Effect.flip(
        nukoBotCheckBackAction({
          action: "schedule",
          runAt: "1970-01-01T00:00:30.000Z" as never,
          note: "Too soon",
        }),
      );
      assert.include(tooSoon.message, "between 1 minute and 90 days");

      const noOffset = yield* Effect.flip(
        nukoBotCheckBackAction({
          action: "schedule",
          runAt: "2026-12-05T10:00:00" as never,
          note: "Missing offset",
        }),
      );
      assert.include(noOffset.message, "explicit timezone offset");

      const created = yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 2,
        note: "Will cancel",
      });
      yield* nukoBotCheckBackAction({ action: "cancel", checkBackId: created.checkBackId! });
      yield* TestClock.adjust("10 minutes");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);

      // A check-back stuck in `starting` after a transient delivery failure can still be cancelled
      // and will not fire once delivery recovers.
      const retrying = yield* service.schedule({
        botThreadId: botId,
        delayMinutes: 2,
        note: "Cancel while retrying",
        setBy: "bot",
      });
      yield* TestClock.adjust("3 minutes");
      world.state.failSend = true;
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);
      yield* service.cancel(botId, retrying.checkBackId);
      world.state.failSend = false;
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);
    }),
  );
});
