import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isBotChatMessage } from "@t3tools/contracts/bots";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { NukoRestartPause } from "../restartPause.ts";
import { SafeHttpError, type SafeHttpResponse } from "../httpSafety.ts";
import { NukoGhError } from "../pullRequests/github.ts";
import { nukoLaterNotices } from "../wakeNews.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { decorateBots } from "../routines/routineWakes.ts";
import * as CheckBackService from "./CheckBackService.ts";
import { NukoBotCheckBack, nukoBotCheckBackAction } from "./tool.ts";
import { CheckBackProbes } from "./until.ts";

const botId = ThreadId.make("bot-checkback-1");
const otherBotId = ThreadId.make("bot-checkback-2");
const ownedThreadId = ThreadId.make("thread-owned-1");
const ownedThread2Id = ThreadId.make("thread-owned-2");
const unownedThreadId = ThreadId.make("thread-unowned-1");
const subagentThreadId = ThreadId.make("thread-subagent-1");
const projectId = ProjectId.make("proj-cb");

interface SentMessage {
  readonly threadId: ThreadId;
  readonly messageId: string;
  readonly text: string;
  readonly createdBy: string;
  readonly creationSource: string;
  readonly mode: string;
  readonly requireOwnerBotThreadId?: ThreadId | undefined;
}

const makeWorld = (
  probesOverride?: Partial<{
    readonly pullRequest: CheckBackProbes["Service"]["pullRequest"];
    readonly httpGet: (
      url: string,
      options?: { readonly etag?: string | null; readonly lastModified?: string | null },
    ) => Effect.Effect<SafeHttpResponse, SafeHttpError>;
    readonly threadRuns: CheckBackProbes["Service"]["threadRuns"];
    readonly onSendDelay?: (text: string) => Effect.Effect<void>;
  }>,
) => {
  const sent: Array<SentMessage> = [];
  const deliveredByThread = new Map<ThreadId, Set<string>>();
  const state = {
    restartPaused: false,
    failSend: false,
    ownedThreadArchived: false,
    ownedThreadGroupedUnder: botId as ThreadId | null,
    prState: "OPEN",
    prChecks: "PENDING" as string | null,
    prCancelledAt: null as string | null,
    prEndedAt: null as string | null,
    httpStatus: 503,
    threadBusy: true,
    threadLastEnded: null as { readonly at: string; readonly status: string } | null,
  };
  const botRow = {
    id: botId,
    projectId,
    lineage: { parentThreadId: null },
    groupedUnderThreadId: null,
    botConfig: { enabled: true, avatar: "owl" },
    deletedAt: null,
    archivedAt: null,
  };
  const otherBotRow = {
    id: otherBotId,
    projectId,
    lineage: { parentThreadId: null },
    groupedUnderThreadId: null,
    botConfig: { enabled: true, avatar: "fox" },
    deletedAt: null,
    archivedAt: null,
  };
  const makeOwnedRow = (id: ThreadId) => ({
    id,
    projectId,
    lineage: { parentThreadId: null },
    groupedUnderThreadId: id === ownedThreadId ? state.ownedThreadGroupedUnder : botId,
    botConfig: undefined,
    deletedAt: null,
    archivedAt: id === ownedThreadId && state.ownedThreadArchived ? DateTime.makeUnsafe(100) : null,
  });
  const unownedRow = {
    id: unownedThreadId,
    projectId,
    lineage: { parentThreadId: null },
    groupedUnderThreadId: otherBotId,
    botConfig: undefined,
    deletedAt: null,
    archivedAt: null,
  };
  const subagentRow = {
    id: subagentThreadId,
    projectId,
    lineage: { parentThreadId: botId, relationshipToParent: "subagent" as const },
    groupedUnderThreadId: botId,
    botConfig: undefined,
    deletedAt: null,
    archivedAt: null,
  };

  const layer = Layer.mergeAll(
    Layer.mock(BotService.BotService)({
      isBot: (id) => Effect.succeed(id === botId || id === otherBotId),
    }),
    Layer.mock(ProjectionStoreV2)({
      findThread: (id) =>
        Effect.sync(() => {
          if (id === botId) return botRow as never;
          if (id === otherBotId) return otherBotRow as never;
          if (id === ownedThreadId) return makeOwnedRow(ownedThreadId) as never;
          if (id === ownedThread2Id) return makeOwnedRow(ownedThread2Id) as never;
          if (id === unownedThreadId) return unownedRow as never;
          if (id === subagentThreadId) return subagentRow as never;
          return null;
        }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ activeRunId: "run-1" } as never),
      sendToThread: (input) =>
        Effect.gen(function* () {
          if (probesOverride?.onSendDelay !== undefined) {
            yield* probesOverride.onSendDelay(input.text);
          }
          if (state.failSend) return yield* Effect.fail("offline" as never);
          sent.push({
            threadId: input.threadId,
            messageId: String(input.messageId),
            text: input.text,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
            mode: input.mode,
            requireOwnerBotThreadId: input.requireOwnerBotThreadId,
          });
          const set = deliveredByThread.get(input.threadId) ?? new Set<string>();
          set.add(String(input.messageId));
          deliveredByThread.set(input.threadId, set);
        }) as never,
      getThreadRecords: (threadId, _sections, opts) => {
        if (opts?.messageIds !== undefined) {
          const deliveredIds = deliveredByThread.get(threadId) ?? new Set<string>();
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
    Layer.mock(CheckBackProbes)({
      pullRequest:
        probesOverride?.pullRequest ??
        (() =>
          Effect.sync(() => ({
            state: state.prState,
            checks: state.prChecks,
            checksDone: state.prChecks === "SUCCESS" || state.prCancelledAt !== null,
            cancelledAt: state.prCancelledAt,
            endedAt: state.prEndedAt,
          }))),
      httpGet:
        (probesOverride?.httpGet as CheckBackProbes["Service"]["httpGet"] | undefined) ??
        (() =>
          Effect.sync(() => ({
            status: state.httpStatus,
            etag: null,
            lastModified: null,
            body: "",
            truncated: false,
          }))),
      threadRuns:
        probesOverride?.threadRuns ??
        (() => Effect.sync(() => ({ busy: state.threadBusy, lastEnded: state.threadLastEnded }))),
    }),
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

  return { state, sent, deliveredByThread, run, layer };
};

const decodeCheckBack = Schema.decodeEffect(NukoBotCheckBack.parametersSchema);

it.effect("fires at most once when due and never fires before runAt", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      yield* SlowClock.adjust("1 second");
      const scheduled = yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 5,
        note: "Verify staging deploy finished.",
      });
      assert.isDefined(scheduled.checkBackId);
      assert.strictEqual(scheduled.checkBacks[0]?.setBy, "owner");

      // Too early -> nothing sent.
      yield* SlowClock.adjust("4 minutes");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);

      // Due on time (within 2m) -> fires once, NO late-wake disclosure.
      yield* SlowClock.adjust("1 minute");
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

it.effect("a 2,000-character note reaches the Bot whole when it wakes", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      yield* SlowClock.adjust("1 second");
      const note = `${"Look at the deploy again. ".repeat(76)}Then tell the web Bot.`;
      const sent = yield* decodeCheckBack({
        action: "schedule",
        delayMinutes: 5,
        note: note.padEnd(2_000, "."),
      });
      yield* nukoBotCheckBackAction(sent);
      yield* SlowClock.adjust("5 minutes");
      yield* service.pollDue();
      assert.include(world.sent[0]!.text, note.padEnd(2_000, "."));
    }),
  );
});

it.effect(
  "until: wakes once when the condition comes true, before the deadline, with no model turn",
  () => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 60,
          note: "If checks pass, merge #12.",
          until: { type: "pr_checks_done", pr: "https://github.com/acme/app/pull/12" },
        });

        yield* SlowClock.adjust("1 minute");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 0);

        world.state.prChecks = "SUCCESS";
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, "Condition met before the deadline");
        assert.include(
          world.sent[0]!.text,
          "Checks passed on https://github.com/acme/app/pull/12.",
        );
        assert.include(world.sent[0]!.text, "If checks pass, merge #12.");

        // The deadline passing later sends nothing more.
        yield* SlowClock.adjust("2 hours");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
      }),
    );
  },
);

it.effect.each([
  ["merged", '{"repository":"acme/app","number":12,"state":"merged"}', 0],
  ["merged, set for its worker,", '{"repository":"acme/app","number":12,"state":"merged"}', 0],
  ["tried to merge", '{"repository":"acme/app","number":12,"state":"open"}', 1],
] as const)(
  "until: a check-back on a pull request the Bot itself %s meanwhile",
  ([what, answered, wakes]) => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        const sql = yield* SqlClient.SqlClient;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 60,
          note: "If checks pass, merge #12.",
          until: { type: "pr_checks_done", pr: "https://github.com/acme/app/pull/12" },
          ...(what.includes("worker") ? { threadId: ownedThreadId } : {}),
        });
        yield* SlowClock.adjust("1 minute");
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            'merge', ${botId}, 'run-1', 1, 'dynamic_tool', 'completed', ${at},
            ${JSON.stringify({
              type: "dynamic_tool",
              toolName: "mcp__t3-code__pull_request_merge",
              input: { number: 12 },
              output: { content: [{ type: "text", text: answered }] },
            })}
          )
        `;
        world.state.prChecks = "SUCCESS";
        yield* service.pollDue();
        assert.lengthOf(world.sent, wakes);
        yield* SlowClock.adjust("2 hours");
        yield* service.pollDue();
        assert.lengthOf(world.sent, wakes);
      }),
    );
  },
);

it.effect.each([
  ["Once checks pass, merge #12.", 0, "Once checks pass, merge #12."],
  ["Merge #12. Then deploy.", 1, ""],
  ["Merge #12 & deploy", 1, ""],
  ["Merge #12 if green. Wait for lint and tests.", 0, "Wait for lint and tests."],
  ["Tell the worker the result.", 0, "Tell the worker the result."],
  ["Merge #12 into the release branch, deploy.", 0, "deploy"],
  ["Once #12 is merged, tell the worker.", 1, ""],
] as const)(
  "until: a pull request someone ended first, for the note %s",
  ([note, wakes, waits]) => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 60,
          note,
          until: { type: "pr_checks_done", pr: "https://github.com/acme/app/pull/12" },
        });
        yield* SlowClock.adjust("1 minute");
        world.state.prState = "MERGED";
        world.state.prEndedAt = DateTime.formatIso(yield* DateTime.now);
        world.state.prChecks = "SUCCESS";
        yield* service.pollDue();
        assert.lengthOf(world.sent, wakes);
        const later = yield* nukoLaterNotices(
          yield* SqlClient.SqlClient,
          { id: RunId.make("run-2"), threadId: botId, userMessageId: MessageId.make("next") },
          new Set(),
        );
        assert.include(later, waits);
        assert.strictEqual(later === "", waits === "");
      }),
    );
  },
);

it.effect("until: a cancelled run is no result until 30 minutes pass without a new one", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 120,
        note: "If checks pass, merge #12.",
        until: { type: "pr_checks_done", pr: "https://github.com/acme/app/pull/12" },
      });
      world.state.prCancelledAt = DateTime.formatIso(yield* DateTime.now);
      yield* SlowClock.adjust("29 minutes");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);
      yield* SlowClock.adjust("1 minute");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 1);
      assert.include(world.sent[0]!.text, "were cancelled");
    }),
  );
});

it.effect("until: wakes at the deadline and says the condition was not met", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 10,
        note: "Check the status page.",
        until: { type: "url", url: "https://status.acme.dev/version", text: "v2.4" },
      });
      for (let minute = 0; minute < 10; minute += 1) {
        yield* SlowClock.adjust("1 minute");
        yield* service.pollDue();
      }
      assert.lengthOf(world.sent, 1);
      assert.include(world.sent[0]!.text, "Deadline reached; the condition was not met");
      assert.notInclude(world.sent[0]!.text, "Condition met");
    }),
  );
});

it.effect("until thread_idle: counts only a run that ends after scheduling", () => {
  const world = makeWorld();
  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      world.state.threadBusy = false;
      world.state.threadLastEnded = { at: "1970-01-01T00:00:00.000Z", status: "completed" };
      yield* SlowClock.adjust("1 second");
      yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 60,
        note: "Review the worker's result.",
        until: { type: "thread_idle", threadId: ownedThreadId },
      });
      yield* SlowClock.adjust("1 minute");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);

      world.state.threadLastEnded = { at: "1970-01-01T00:01:30.000Z", status: "completed" };
      yield* SlowClock.adjust("1 minute");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 1);
      assert.include(world.sent[0]!.text, `Thread ${ownedThreadId} is idle`);

      const refused = yield* Effect.flip(
        nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 60,
          note: "Not mine.",
          until: { type: "thread_idle", threadId: unownedThreadId },
        }),
      );
      assert.include(refused.message, "another Bot or a thread you lead");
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
        yield* SlowClock.adjust("15 minutes");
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
      yield* SlowClock.adjust("10 minutes");
      yield* service.pollDue();
      assert.lengthOf(world.sent, 0);
    }),
  );
});

it.effect(
  "B4 proof: thread-scoped reminder wakes the target thread once, stays silent to Alex, and creates no routine",
  () => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        const sql = yield* SqlClient.SqlClient;
        yield* SlowClock.adjust("1 second");

        const scheduled = yield* nukoBotCheckBackAction({
          action: "schedule",
          threadId: ownedThreadId,
          in: "5m",
          note: "Check handout store responses again.",
          noSync: true,
        });
        assert.isDefined(scheduled.checkBackId);
        assert.strictEqual(scheduled.checkBacks[0]?.threadId, ownedThreadId);
        assert.strictEqual(scheduled.checkBacks[0]?.noSync, true);

        // Creates ZERO routines / scheduled_tasks rows and leaves `nuko_check_backs` empty
        // (downgrade-safe: older servers querying `nuko_check_backs` will never misdeliver it).
        const scheduledTasks = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM scheduled_tasks
        `;
        assert.strictEqual(scheduledTasks[0]?.count ?? 0, 0);
        const legacyRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM nuko_check_backs
        `;
        assert.strictEqual(legacyRows[0]?.count ?? 0, 0);
        const routineOwnerTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_bot_routines'
        `;
        if (routineOwnerTable.length > 0) {
          const routineOwners = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM nuko_bot_routines
          `;
          assert.strictEqual(routineOwners[0]?.count ?? 0, 0);
        }

        // Too early -> nothing sent.
        yield* SlowClock.adjust("4 minutes");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 0);

        // Due at 5m -> wakes ownedThreadId (not botId) once, silent to Alex (createdBy: agent),
        // carrying the silent wakeId prefix and dispatch-lock ownership guard.
        yield* SlowClock.adjust("1 minute");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
        const delivered = world.sent[0]!;
        assert.strictEqual(delivered.threadId, ownedThreadId);
        assert.strictEqual(delivered.createdBy, "agent");
        assert.strictEqual(delivered.creationSource, "server");
        assert.strictEqual(delivered.mode, "queue");
        assert.strictEqual(delivered.requireOwnerBotThreadId, botId);
        assert.isTrue(
          delivered.messageId.startsWith(CheckBackService.SILENT_THREAD_REMINDER_WAKE_PREFIX),
        );
        assert.isFalse(isBotChatMessage({ createdBy: delivered.createdBy }));
        assert.include(delivered.text, `Thread reminder (${scheduled.checkBackId}`);
        assert.include(delivered.text, "Silent reminder (noSync)");
        assert.include(delivered.text, "Check handout store responses again.");

        // Subsequent polls never fire again.
        yield* SlowClock.adjust("10 minutes");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
      }),
    );
  },
);

it.effect(
  "supports in/at parsing, self-thread silent reminders, thread-scoped list/cancel, and ownership/liveness guards",
  () => {
    const world = makeWorld();
    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        assert.strictEqual(CheckBackService.parseCheckBackDelayMs("5m"), 5 * 60_000);
        assert.strictEqual(CheckBackService.parseCheckBackDelayMs("1h30m"), 90 * 60_000);
        assert.strictEqual(CheckBackService.parseCheckBackDelayMs("2h 15m"), 135 * 60_000);
        assert.strictEqual(CheckBackService.parseCheckBackDelayMs("90s"), 90_000);
        assert.isNull(CheckBackService.parseCheckBackDelayMs("0m"));
        assert.isNull(CheckBackService.parseCheckBackDelayMs("5m5m"));
        assert.isNull(CheckBackService.parseCheckBackDelayMs("5x"));
        assert.isNull(CheckBackService.parseCheckBackDelayMs("-5m"));

        // Strict ISO-8601 timestamp validation for `at` / `runAt`: rejects impossible calendar dates,
        // date-only strings, non-ISO text, missing offset, and invalid offsets.
        assert.isNull(CheckBackService.parseStrictIsoTimestampMs("2026-02-30T10:00:00Z"));
        assert.isNull(CheckBackService.parseStrictIsoTimestampMs("2026-02-29T10:00:00Z"));
        assert.isNull(CheckBackService.parseStrictIsoTimestampMs("2026-12-10Z"));
        assert.isNull(CheckBackService.parseStrictIsoTimestampMs("Dec 10 2026 Z"));
        assert.isNull(CheckBackService.parseStrictIsoTimestampMs("2026-12-10T10:00:00"));
        assert.isNull(CheckBackService.parseStrictIsoTimestampMs("2026-12-10T10:00:00+25:00"));
        assert.isNotNull(CheckBackService.parseStrictIsoTimestampMs("2028-02-29T10:00:00Z"));
        assert.isNotNull(CheckBackService.parseStrictIsoTimestampMs("2026-12-09T16:30:00-05:00"));

        const impossibleDateErr = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "schedule",
            at: "1970-02-30T00:05:00Z" as never,
            note: "Impossible date",
          }),
        );
        assert.include(impossibleDateErr.message, "valid ISO-8601 timestamp");

        // Rejects `noSync` when `threadId` is omitted (never silently ignored).
        const noSyncWithoutThread = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "schedule",
            in: "5m",
            noSync: false,
            note: "Missing threadId",
          }),
        );
        assert.include(noSyncWithoutThread.message, "noSync requires threadId");

        // Rejects conflicting timing parameters (in + delayMinutes, or at + runAt).
        const bothErr = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "schedule",
            in: "5m",
            delayMinutes: 5,
            note: "Ambiguous",
          }),
        );
        assert.include(bothErr.message, "exactly one of in, delayMinutes, at, or runAt");

        // Rejects another Bot's thread, unowned thread, and read-only subagent thread.
        const otherBotErr = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "schedule",
            threadId: otherBotId,
            in: "5m",
            note: "Cross-bot",
          }),
        );
        assert.include(otherBotErr.message, "another Bot");

        const unownedErr = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "schedule",
            threadId: unownedThreadId,
            in: "5m",
            note: "Not mine",
          }),
        );
        assert.include(unownedErr.message, "not led by this Bot");

        const subagentErr = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "schedule",
            threadId: subagentThreadId,
            in: "5m",
            note: "Subagent",
          }),
        );
        assert.include(subagentErr.message, "subagent");

        // Schedule reminders on two distinct threads + Bot's own thread (using `at`).
        const r1 = yield* nukoBotCheckBackAction({
          action: "schedule",
          threadId: ownedThreadId,
          in: "5m",
          note: "Thread 1 check",
        });
        const r2 = yield* nukoBotCheckBackAction({
          action: "schedule",
          threadId: ownedThread2Id,
          at: "1970-01-01T00:05:00.000Z" as never,
          note: "Thread 2 check",
          noSync: false,
        });
        const rSelf = yield* nukoBotCheckBackAction({
          action: "schedule",
          threadId: botId,
          in: "5m",
          note: "Self-thread silent check",
        });

        // List filtered by threadId only returns that thread's reminders.
        const list1 = yield* nukoBotCheckBackAction({ action: "list", threadId: ownedThreadId });
        assert.deepStrictEqual(
          list1.checkBacks.map((cb) => cb.checkBackId),
          [r1.checkBackId],
        );

        // Thread-scoped cancel refuses to cancel a reminder belonging to another thread.
        const wrongThreadCancel = yield* Effect.flip(
          nukoBotCheckBackAction({
            action: "cancel",
            threadId: ownedThreadId,
            checkBackId: r2.checkBackId!,
          }),
        );
        assert.strictEqual(wrongThreadCancel.code, "invalid_request");

        // Archive ownedThreadId before runAt -> pollDue drops r1 cleanly and delivers r2 + rSelf.
        world.state.ownedThreadArchived = true;
        yield* SlowClock.adjust("5 minutes");
        yield* service.pollDue();

        assert.lengthOf(world.sent, 2);
        const sentToT2 = world.sent.find((m) => m.threadId === ownedThread2Id);
        const sentToSelf = world.sent.find((m) => m.threadId === botId);
        assert.isDefined(sentToT2);
        assert.notInclude(sentToT2!.text, "Silent reminder (noSync)");
        assert.isDefined(sentToSelf);
        assert.include(sentToSelf!.text, "Silent reminder (noSync)");
        assert.isUndefined(world.sent.find((m) => m.threadId === ownedThreadId));

        // Dropped state is recorded for r1.
        const settled = yield* nukoBotCheckBackAction({
          action: "list",
          threadId: ownedThreadId,
          includeSettled: true,
        });
        assert.strictEqual(settled.checkBacks[0]?.state, "dropped");
        void rSelf;
      }),
    );
  },
);

it.effect("keeps legacy nuko_check_backs rows readable alongside nuko_thread_reminders", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE nuko_check_backs (
        check_back_id TEXT PRIMARY KEY,
        bot_thread_id TEXT NOT NULL,
        run_at TEXT NOT NULL,
        note TEXT NOT NULL,
        state TEXT NOT NULL,
        starting_at TEXT,
        set_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        wake_id TEXT NOT NULL,
        sent_at TEXT
      )
    `;
    yield* sql`
      INSERT INTO nuko_check_backs (
        check_back_id, bot_thread_id, run_at, note, state, starting_at, set_by, created_at, wake_id, sent_at
      ) VALUES (
        'cb_legacy1', ${botId}, '1970-01-01T00:02:00.000Z', 'Legacy note',
        'scheduled', NULL, 'bot', '1970-01-01T00:00:00.000Z', 'nuko:checkback:cb_legacy1', NULL
      )
    `;
    const listBefore = yield* CheckBackService.CheckBackService.pipe(
      Effect.flatMap((svc) => svc.list(botId)),
      Effect.provide(CheckBackService.layer),
    );
    assert.lengthOf(listBefore, 1);
    assert.isNull(listBefore[0]?.targetThreadId);
    assert.strictEqual(listBefore[0]?.noSync, true);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.mock(ProjectionStoreV2)({ findThread: () => Effect.succeed(null) }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.succeed(NukoRestartPause)(Effect.succeed(false)),
        Layer.mock(CheckBackProbes)({}),
      ),
    ),
  ),
);

it.effect(
  "suppresses parent-Bot wake via decorateBots for completed noSync thread reminders, but forwards non-silent, failed, or user-steered runs",
  () => {
    const forwarded: Array<string> = [];
    const forgotten: Array<string> = [];
    const runSilent = RunId.make("run-silent");
    const runLoud = RunId.make("run-loud");
    const runSteered = RunId.make("run-steered");

    const recordsByRun = new Map<
      RunId,
      {
        readonly runs: ReadonlyArray<{ readonly id: RunId; readonly userMessageId: MessageId }>;
        readonly messages: ReadonlyArray<{
          readonly id: MessageId;
          readonly runId: RunId;
          readonly createdBy: "agent" | "user";
          readonly creationSource: "server" | "web";
        }>;
      }
    >([
      [
        runSilent,
        {
          runs: [
            { id: runSilent, userMessageId: MessageId.make("nuko:thread-reminder:silent:cb_1") },
          ],
          messages: [
            {
              id: MessageId.make("nuko:thread-reminder:silent:cb_1"),
              runId: runSilent,
              createdBy: "agent",
              creationSource: "server",
            },
          ],
        },
      ],
      [
        runLoud,
        {
          runs: [{ id: runLoud, userMessageId: MessageId.make("nuko:thread-reminder:cb_2") }],
          messages: [
            {
              id: MessageId.make("nuko:thread-reminder:cb_2"),
              runId: runLoud,
              createdBy: "agent",
              creationSource: "server",
            },
          ],
        },
      ],
      [
        runSteered,
        {
          runs: [
            { id: runSteered, userMessageId: MessageId.make("nuko:thread-reminder:silent:cb_3") },
          ],
          messages: [
            {
              id: MessageId.make("nuko:thread-reminder:silent:cb_3"),
              runId: runSteered,
              createdBy: "agent",
              creationSource: "server",
            },
            {
              id: MessageId.make("msg-human-steer"),
              runId: runSteered,
              createdBy: "user",
              creationSource: "web",
            },
          ],
        },
      ],
    ]);

    const innerBotLayer = Layer.mock(BotService.BotService)({
      handleMilestone: (event) =>
        Effect.sync(() => {
          forwarded.push(`${event.type}:${event.type === "thread.run_settled" ? event.runId : ""}`);
        }),
      forgetWorkerEnd: (_threadId, runId) =>
        Effect.sync(() => {
          forgotten.push(String(runId));
        }),
    });

    const decorated = decorateBots(innerBotLayer).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(RoutineService.RoutineService)({
            handleRunSettled: () => Effect.succeed(false),
            awaitsResult: () => Effect.succeed(false),
          }),
          Layer.mock(ProjectionStoreV2)({
            findThread: (id) =>
              Effect.succeed(
                (id === botId
                  ? { id: botId, lineage: { parentThreadId: null }, botConfig: { enabled: true } }
                  : { id, lineage: { parentThreadId: null }, botConfig: undefined }) as never,
              ),
            getThreadRecords: (_threadId, _sections, opts) => {
              const id = opts?.runIds?.[0];
              return Effect.succeed(
                (id !== undefined ? recordsByRun.get(id) : { runs: [], messages: [] }) as never,
              );
            },
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      // 1) Completed noSync:true thread reminder -> swallowed, forgetWorkerEnd called, NO parent wake.
      yield* bots.handleMilestone(
        {
          id: "m-1",
          type: "thread.run_settled",
          threadId: ownedThreadId,
          runId: runSilent,
          outcome: "completed",
        } as never,
        false,
      );
      assert.deepStrictEqual(forwarded, []);
      assert.deepStrictEqual(forgotten, [String(runSilent)]);

      // 2) Failed noSync:true thread reminder -> NOT swallowed, parent Bot is woken.
      yield* bots.handleMilestone(
        {
          id: "m-2",
          type: "thread.run_settled",
          threadId: ownedThreadId,
          runId: runSilent,
          outcome: "failed",
        } as never,
        false,
      );
      assert.deepStrictEqual(forwarded, [`thread.run_settled:${runSilent}`]);

      // 3) noSync:false thread reminder -> NOT swallowed.
      yield* bots.handleMilestone(
        {
          id: "m-3",
          type: "thread.run_settled",
          threadId: ownedThreadId,
          runId: runLoud,
          outcome: "completed",
        } as never,
        false,
      );
      assert.include(forwarded, `thread.run_settled:${runLoud}`);

      // 4) User-steered silent reminder -> NOT swallowed.
      yield* bots.handleMilestone(
        {
          id: "m-4",
          type: "thread.run_settled",
          threadId: ownedThreadId,
          runId: runSteered,
          outcome: "completed",
        } as never,
        false,
      );
      assert.include(forwarded, `thread.run_settled:${runSteered}`);

      // 5) Silent reminder on the Bot's OWN main thread -> NOT swallowed so noteMessaged still
      // stamps messagedAt if the Bot alerts Alex via send_to_user.
      forwarded.length = 0;
      yield* bots.handleMilestone(
        {
          id: "m-5",
          type: "thread.run_settled",
          threadId: botId,
          runId: runSilent,
          outcome: "completed",
        } as never,
        false,
      );
      assert.deepStrictEqual(forwarded, [`thread.run_settled:${runSilent}`]);
    }).pipe(Effect.provide(decorated));
  },
);

it.effect(
  "dedupes concurrent same-sweep PR and HTTP check-backs with lossless wake equivalence",
  () => {
    let prCalls = 0;
    let httpCalls = 0;
    let httpResponse: SafeHttpResponse = {
      status: 503,
      etag: null,
      lastModified: null,
      body: "booting",
      truncated: false,
    };
    const world = makeWorld({
      pullRequest: () =>
        Effect.gen(function* () {
          prCalls += 1;
          yield* Effect.yieldNow;
          return {
            state: world.state.prState,
            checks: world.state.prChecks,
            checksDone: world.state.prChecks === "SUCCESS",
            cancelledAt: null,
            endedAt: null,
          };
        }),
      httpGet: () =>
        Effect.gen(function* () {
          httpCalls += 1;
          yield* Effect.yieldNow;
          return httpResponse;
        }),
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        for (const note of ["PR checks A", "PR checks B", "PR checks C"]) {
          yield* nukoBotCheckBackAction({
            action: "schedule",
            delayMinutes: 60,
            note,
            until: {
              type: "pr_checks_done",
              pr:
                note === "PR checks C"
                  ? "https://github.com/acme/app/pull/12/"
                  : "https://github.com/acme/app/pull/12",
            },
          });
        }
        for (const note of ["PR merged A", "PR merged B"]) {
          yield* nukoBotCheckBackAction({
            action: "schedule",
            delayMinutes: 60,
            note,
            until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/12" },
          });
        }
        for (const [note, text] of [
          ["HTTP ready A", "ready"],
          ["HTTP ready B", "ready"],
          ["HTTP v2 A", "v2"],
          ["HTTP v2 B", "v2"],
        ] as const) {
          yield* nukoBotCheckBackAction({
            action: "schedule",
            delayMinutes: 60,
            note,
            until: { type: "url", url: "https://status.acme.dev/health", text },
          });
        }

        yield* SlowClock.adjust("1 minute");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 1);
        assert.strictEqual(httpCalls, 1);
        assert.lengthOf(world.sent, 0);

        world.state.prChecks = "SUCCESS";
        httpResponse = {
          status: 200,
          etag: null,
          lastModified: null,
          body: "service ready",
          truncated: false,
        };
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);
        assert.strictEqual(httpCalls, 2);
        assert.lengthOf(world.sent, 5);
        for (const expected of [
          "PR checks A",
          "PR checks B",
          "PR checks C",
          "HTTP ready A",
          "HTTP ready B",
        ]) {
          assert.isTrue(world.sent.some((item) => item.text.includes(expected)));
        }

        world.state.prState = "MERGED";
        httpResponse = {
          status: 200,
          etag: null,
          lastModified: null,
          body: "service v2",
          truncated: false,
        };
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);
        assert.strictEqual(httpCalls, 3);
        assert.lengthOf(world.sent, 9);
        for (const expected of ["PR merged A", "PR merged B", "HTTP v2 A", "HTTP v2 B"]) {
          assert.isTrue(world.sent.some((item) => item.text.includes(expected)));
        }
      }),
    );
  },
);

it.effect("sends If-None-Match and reuses the exact cached HTTP body on 304 Not Modified", () => {
  const seenEtags: Array<string | null | undefined> = [];
  let response: SafeHttpResponse = {
    status: 200,
    etag: '"v1"',
    lastModified: null,
    body: "release v1",
    truncated: false,
  };
  const world = makeWorld({
    httpGet: (_url, opts) =>
      Effect.sync(() => {
        seenEtags.push(opts?.etag);
        return response;
      }),
  });

  return world.run(
    Effect.gen(function* () {
      const service = yield* CheckBackService.CheckBackService;
      yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 60,
        note: "Wait for v2",
        until: { type: "url", url: "https://status.acme.dev/release", text: "release v2" },
      });

      yield* SlowClock.adjust("1 minute");
      yield* service.pollDue();
      assert.deepStrictEqual(seenEtags, [undefined]);
      assert.lengthOf(world.sent, 0);

      yield* nukoBotCheckBackAction({
        action: "schedule",
        delayMinutes: 60,
        note: "Match cached v1 on 304",
        until: { type: "url", url: "https://status.acme.dev/release", text: "release v1" },
      });
      response = {
        status: 304,
        etag: '"v1-refreshed"',
        lastModified: null,
        body: "",
        truncated: false,
      };
      yield* SlowClock.adjust("30 seconds");
      yield* service.pollDue();
      assert.deepStrictEqual(seenEtags, [undefined, '"v1"']);
      assert.lengthOf(world.sent, 1);
      assert.include(world.sent[0]!.text, "Match cached v1 on 304");

      response = {
        status: 200,
        etag: '"v2"',
        lastModified: null,
        body: "release v2",
        truncated: false,
      };
      yield* SlowClock.adjust("30 seconds");
      yield* service.pollDue();
      assert.deepStrictEqual(seenEtags, [undefined, '"v1"', '"v1-refreshed"']);
      assert.lengthOf(world.sent, 2);
      assert.include(world.sent[1]!.text, "Wait for v2");
    }),
  );
});

it.effect(
  "backs off repeated transient PR/HTTP errors without delaying deadlines or losing errors",
  () => {
    let prCalls = 0;
    let httpCalls = 0;
    let failHttp = true;
    const world = makeWorld({
      pullRequest: () =>
        Effect.suspend(() => {
          prCalls += 1;
          return Effect.fail(new NukoGhError({ message: "gh failed: HTTP 502" }));
        }),
      httpGet: () =>
        Effect.suspend(() => {
          httpCalls += 1;
          if (failHttp) return Effect.fail(new SafeHttpError({ message: "HTTP 503 upstream" }));
          return Effect.succeed({
            status: 200,
            etag: null,
            lastModified: null,
            body: "recovered",
            truncated: false,
          });
        }),
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 4,
          note: "PR deadline check A",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/99" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 4,
          note: "PR deadline check B",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/99" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 10,
          note: "HTTP recovery check",
          until: { type: "url", url: "https://flaky.acme.dev/status", text: "recovered" },
        });

        yield* service.pollDue();
        assert.strictEqual(prCalls, 1);
        assert.strictEqual(httpCalls, 1);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);
        assert.strictEqual(httpCalls, 2);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);
        assert.strictEqual(httpCalls, 2);

        failHttp = false;
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);
        assert.strictEqual(httpCalls, 3);
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, "HTTP recovery check");

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 4);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 3);
        const prWakes = world.sent.filter((item) => item.text.includes("PR deadline check"));
        assert.lengthOf(prWakes, 2);
        for (const wake of prWakes) {
          assert.include(wake.text, "Deadline reached; the condition was not met");
          assert.include(wake.text, "Last check failed: gh failed: HTTP 502");
          assert.notInclude(wake.text, "Late wake:");
        }
      }),
    );
  },
);

it.effect(
  "runs one final check at deadline when latest check was skipped by backoff and reports met",
  () => {
    let prFail = true;
    let httpFail = true;
    let prCalls = 0;
    let httpCalls = 0;
    const world = makeWorld({
      pullRequest: () =>
        Effect.suspend(() => {
          prCalls += 1;
          if (prFail) return Effect.fail(new NukoGhError({ message: "gh failed: HTTP 502" }));
          return Effect.succeed({
            state: "MERGED",
            checks: "SUCCESS",
            checksDone: true,
            cancelledAt: null,
            endedAt: null,
          });
        }),
      httpGet: () =>
        Effect.suspend(() => {
          httpCalls += 1;
          if (httpFail) return Effect.fail(new SafeHttpError({ message: "HTTP 503 upstream" }));
          return Effect.succeed({
            status: 200,
            etag: null,
            lastModified: null,
            body: "healthy",
            truncated: false,
          });
        }),
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "90s",
          note: "PR met during backoff",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/77" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "90s",
          note: "HTTP met during backoff",
          until: { type: "url", url: "https://recover.acme.dev/health", text: "healthy" },
        });

        yield* service.pollDue();
        assert.strictEqual(prCalls, 1);
        assert.strictEqual(httpCalls, 1);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);
        assert.strictEqual(httpCalls, 2);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);
        assert.strictEqual(httpCalls, 2);
        assert.lengthOf(world.sent, 0);

        prFail = false;
        httpFail = false;
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);
        assert.strictEqual(httpCalls, 3);
        assert.lengthOf(world.sent, 2);
        for (const wake of world.sent) {
          assert.include(wake.text, "Condition met (deadline");
          assert.notInclude(wake.text, "Condition met before the deadline");
        }

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);
        assert.strictEqual(httpCalls, 3);
        assert.lengthOf(world.sent, 2);
      }),
    );
  },
);

it.effect(
  "sends deadline wake with latest error without holding up other due rows when final check fails",
  () => {
    let prCalls = 0;
    let errorMessage = "gh failed: HTTP 502";
    const world = makeWorld({
      pullRequest: () =>
        Effect.suspend(() => {
          prCalls += 1;
          return Effect.fail(new NukoGhError({ message: errorMessage }));
        }),
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "90s",
          note: "PR still failing at deadline",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/78" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "90s",
          note: "Plain due reminder",
        });

        yield* service.pollDue();
        assert.strictEqual(prCalls, 1);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 2);

        errorMessage = "gh failed: HTTP 503";
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);
        assert.lengthOf(world.sent, 2);
        assert.include(world.sent[0]!.text, "Plain due reminder");
        assert.include(world.sent[1]!.text, "PR still failing at deadline");
        assert.include(world.sent[1]!.text, "Deadline reached; the condition was not met");
        assert.include(world.sent[1]!.text, "Last check failed: gh failed: HTTP 503");
        assert.notInclude(world.sent[1]!.text, "Late wake:");

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(prCalls, 3);
        assert.lengthOf(world.sent, 2);
      }),
    );
  },
);

it.effect(
  "still runs final check and reports met after a 19s neighbor probe and 8s delivery push past deadline",
  () => {
    let targetFail = true;
    let targetCalls = 0;
    let neighborMatches = false;
    const world = makeWorld({
      pullRequest: () =>
        Effect.suspend(() => {
          targetCalls += 1;
          if (targetFail) return Effect.fail(new NukoGhError({ message: "gh failed: HTTP 502" }));
          return Effect.succeed({
            state: "MERGED",
            checks: "SUCCESS",
            checksDone: true,
            cancelledAt: null,
            endedAt: null,
          });
        }),
      httpGet: () =>
        Effect.gen(function* () {
          if (neighborMatches) {
            yield* Effect.sleep("19 seconds");
            return {
              status: 200,
              etag: null,
              lastModified: null,
              body: "neighbor ready",
              truncated: false,
            };
          }
          return {
            status: 503,
            etag: null,
            lastModified: null,
            body: "waiting",
            truncated: false,
          };
        }),
      onSendDelay: (text) =>
        text.includes("Slow neighbor") ? Effect.sleep("8 seconds") : Effect.void,
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "118s",
          note: "Target PR after slow neighbor",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/79" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 10,
          note: "Slow neighbor",
          until: { type: "url", url: "https://neighbor.acme.dev/status", text: "neighbor ready" },
        });

        yield* service.pollDue();
        assert.strictEqual(targetCalls, 1);

        yield* SlowClock.adjust("31 seconds");
        yield* service.pollDue();
        assert.strictEqual(targetCalls, 2);

        neighborMatches = true;
        yield* SlowClock.adjust("31 seconds");
        const sweepFiber = yield* Effect.forkChild(service.pollDue());
        yield* SlowClock.adjust("19 seconds");
        yield* SlowClock.adjust("8 seconds");
        yield* Fiber.join(sweepFiber);
        assert.strictEqual(targetCalls, 2);
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, "Slow neighbor");

        targetFail = false;
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.strictEqual(targetCalls, 3);
        assert.lengthOf(world.sent, 2);
        assert.include(world.sent[1]!.text, "Target PR after slow neighbor");
        assert.include(world.sent[1]!.text, "Condition met (deadline");
      }),
    );
  },
);

it.effect(
  "runs slow final probes concurrently with ordinary waiting checks and delivers fast final checks immediately",
  () => {
    let slowFinalFail = true;
    let fastFinalFail = true;
    let slowFinalDelay = false;
    let urgentReady = false;
    const world = makeWorld({
      pullRequest: (url) =>
        Effect.gen(function* () {
          if (url.endsWith("/82")) {
            if (fastFinalFail) return yield* new NukoGhError({ message: "gh failed: HTTP 502" });
            return {
              state: "MERGED",
              checks: "SUCCESS",
              checksDone: true,
              cancelledAt: null,
              endedAt: null,
            };
          }
          if (slowFinalDelay) yield* Effect.sleep("19 seconds");
          if (slowFinalFail) return yield* new NukoGhError({ message: "gh failed: HTTP 502" });
          return {
            state: "MERGED",
            checks: "SUCCESS",
            checksDone: true,
            cancelledAt: null,
            endedAt: null,
          };
        }),
      httpGet: () =>
        Effect.sync(() => ({
          status: urgentReady ? 200 : 503,
          etag: null,
          lastModified: null,
          body: urgentReady ? "urgent ok" : "pending",
          truncated: false,
        })),
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "90s",
          note: "Slow final check PR",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/81" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "90s",
          note: "Fast final check PR",
          until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/82" },
        });
        yield* nukoBotCheckBackAction({
          action: "schedule",
          in: "95s",
          note: "Urgent sibling check",
          until: { type: "url", url: "https://urgent.acme.dev/ready", text: "urgent ok" },
        });

        yield* service.pollDue();
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();

        slowFinalFail = false;
        fastFinalFail = false;
        slowFinalDelay = true;
        urgentReady = true;
        yield* SlowClock.adjust("30 seconds");
        const sweepFiber = yield* Effect.forkChild(service.pollDue());
        yield* SlowClock.adjust("1 second");
        assert.isTrue(world.sent.some((item) => item.text.includes("Fast final check PR")));
        assert.isFalse(world.sent.some((item) => item.text.includes("Slow final check PR")));

        yield* SlowClock.adjust("18 seconds");
        yield* Fiber.join(sweepFiber);

        assert.lengthOf(world.sent, 3);
        const urgentWake = world.sent.find((item) => item.text.includes("Urgent sibling check"));
        const fastWake = world.sent.find((item) => item.text.includes("Fast final check PR"));
        const slowWake = world.sent.find((item) => item.text.includes("Slow final check PR"));
        assert.isDefined(urgentWake);
        assert.isDefined(fastWake);
        assert.isDefined(slowWake);
        assert.include(urgentWake!.text, "Condition met before the deadline");
        assert.include(fastWake!.text, "Condition met (deadline");
        assert.include(slowWake!.text, "Condition met (deadline");
      }),
    );
  },
);

it.effect(
  "preserves the pending final check across server restart and atomically persists met state",
  () => {
    let prFail = true;
    let prCalls = 0;
    const world = makeWorld({
      pullRequest: () =>
        Effect.suspend(() => {
          prCalls += 1;
          if (prFail) return Effect.fail(new NukoGhError({ message: "gh failed: HTTP 502" }));
          return Effect.succeed({
            state: "MERGED",
            checks: "SUCCESS",
            checksDone: true,
            cancelledAt: null,
            endedAt: null,
          });
        }),
    });

    const withFreshService = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        | CheckBackService.CheckBackService
        | BotService.BotService
        | ThreadManagementService.ThreadManagementService
        | McpInvocationContext.McpInvocationContext
        | SqlClient.SqlClient
      >,
    ) => effect.pipe(Effect.provide(CheckBackService.layer));

    return Effect.gen(function* () {
      yield* withFreshService(
        Effect.gen(function* () {
          const service = yield* CheckBackService.CheckBackService;
          yield* nukoBotCheckBackAction({
            action: "schedule",
            in: "90s",
            note: "PR across restart",
            until: { type: "pr_merged", pr: "https://github.com/acme/app/pull/80" },
          });
          yield* service.pollDue();
          assert.strictEqual(prCalls, 1);

          yield* SlowClock.adjust("30 seconds");
          yield* service.pollDue();
          assert.strictEqual(prCalls, 2);

          yield* SlowClock.adjust("30 seconds");
          yield* service.pollDue();
          assert.strictEqual(prCalls, 2);
        }),
      );

      prFail = false;
      world.state.failSend = true;
      yield* SlowClock.adjust("30 seconds");
      yield* withFreshService(
        Effect.gen(function* () {
          const service = yield* CheckBackService.CheckBackService;
          yield* service.pollDue();
          assert.strictEqual(prCalls, 3);
          assert.lengthOf(world.sent, 0);

          world.state.failSend = false;
          yield* service.pollDue();
          assert.strictEqual(prCalls, 3);
          assert.lengthOf(world.sent, 1);
          assert.include(world.sent[0]!.text, "PR across restart");
          assert.include(world.sent[0]!.text, "Condition met (deadline");
        }),
      );
    }).pipe(Effect.provide(Layer.merge(world.layer, SqlitePersistence.layerMemory)));
  },
);

it.effect(
  "preserves explicit until.status 304 semantics without falsely triggering on conditional 304",
  () => {
    const seenEtags: Array<string | null | undefined> = [];
    let response: SafeHttpResponse = {
      status: 200,
      etag: '"e1"',
      lastModified: null,
      body: "ok",
      truncated: false,
    };
    const world = makeWorld({
      httpGet: (_url, opts) =>
        Effect.sync(() => {
          seenEtags.push(opts?.etag);
          return response;
        }),
    });

    return world.run(
      Effect.gen(function* () {
        const service = yield* CheckBackService.CheckBackService;
        yield* nukoBotCheckBackAction({
          action: "schedule",
          delayMinutes: 10,
          note: "Wait for explicit 304",
          until: { type: "url", url: "https://cache.acme.dev/check", status: 304 },
        });

        yield* SlowClock.adjust("1 minute");
        yield* service.pollDue();
        assert.deepStrictEqual(seenEtags, [undefined]);
        assert.lengthOf(world.sent, 0);

        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.deepStrictEqual(seenEtags, [undefined, undefined]);
        assert.lengthOf(world.sent, 0);

        response = { status: 304, etag: '"e1"', lastModified: null, body: "", truncated: false };
        yield* SlowClock.adjust("30 seconds");
        yield* service.pollDue();
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, "Condition met before the deadline");
        assert.include(world.sent[0]!.text, "Wait for explicit 304");
      }),
    );
  },
);
