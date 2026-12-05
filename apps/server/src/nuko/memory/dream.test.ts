import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BotError,
  EnvironmentId,
  MessageId,
  NUKO_DREAM_CHECKLIST,
  NUKO_DREAM_TIME,
  NUKO_DREAM_TITLE,
  ProviderInstanceId,
  ROUTINE_NOTHING_TO_REPORT,
  RunId,
  type ModelSelection,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as BotHandlers from "../../mcp/toolkits/bot/handlers.ts";
import { BotToolkit } from "../../mcp/toolkits/bot/tools.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { NUKO_LIST_ONLY_MESSAGE_PREFIX } from "../notifications/messagedKind.ts";
import { NUKO_PRE_COMPACTION_FLUSH_TEXT } from "../botCompaction.ts";
import { nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
import { isToolFreeThread } from "../promises/toolFree.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "../routines/RoutineTestkit.ts";
import {
  DREAM_FAILED_TEXT,
  DREAM_MANAGED_HOOKS_REASON,
  DREAM_NEEDS_CLAUDE_REASON,
  DREAM_WAKE_ID_PREFIX,
  completedRunsInWindow,
  findDreamRun,
  nukoGuardDreamNoteDelete,
  nukoGuardDreamNoteWrite,
  nukoGuardDreamPreferencesChange,
  nukoGuardDreamSharedWrite,
  nukoIsDreamWakeTurn,
  nukoSkipRestartContinuation,
  verifyDreamReply,
} from "./dream.ts";

import {
  legacyExclusions,
  legacyRecoveries,
  legacyTypedText,
  seedLegacyAnswer,
} from "./legacyAnswerTestkit.ts";

const claudeModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};

const makeProvidersLayer = () =>
  Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        label: "Codex",
        provider: "codex",
        status: "ready",
        installed: true,
        enabled: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-12-04T00:00:00.000Z",
        models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: {} }],
      } as never,
      {
        instanceId: ProviderInstanceId.make("claude"),
        driver: "claudeAgent",
        label: "Claude",
        provider: "claudeAgent",
        status: "ready",
        installed: true,
        enabled: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-12-04T00:00:00.000Z",
        models: [{ slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: {} }],
      } as never,
    ]),
  });

const makeNoHooksFsLayer = () =>
  Layer.merge(
    FileSystem.layerNoop({
      readFileString: () =>
        Effect.fail({ _tag: "PlatformError", reason: { _tag: "NotFound" } } as never),
    }),
    Path.layer,
  );

const makeManagedHooksFsLayer = () =>
  Layer.merge(
    FileSystem.layerNoop({
      exists: () => Effect.succeed(true),
      readDirectory: () => Effect.succeed([]),
      readFileString: () => Effect.succeed(JSON.stringify({ hooks: { PreToolUse: [{}] } })),
    }),
    Path.layer,
  );

const insertProjectionMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: string;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server";
    readonly runId?: string | null;
    readonly notification?: unknown;
    readonly context?: { readonly guest?: unknown };
  },
) => {
  const payload = JSON.stringify({
    id: input.id,
    threadId: input.threadId,
    runId: input.runId ?? null,
    nodeId: "node:root",
    role: input.role,
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? (input.role === "user" ? "user" : "agent"),
    creationSource: input.creationSource ?? (input.role === "user" ? "web" : "server"),
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    ...(input.notification === undefined ? {} : { notification: input.notification }),
    ...(input.context === undefined ? {} : { context: input.context }),
  });
  return sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES
      (${input.id}, ${input.threadId}, ${input.runId ?? null}, 'node:root', ${input.role},
       0, ${input.createdAt}, ${input.createdAt}, ${payload})
  `.pipe(Effect.asVoid);
};

describe("nightly dream routine", () => {
  it("drops non-JSON prose, malformed JSON, and missing persisted snapshots (fail-closed)", () => {
    const persisted = {
      ownerMessages: ["Keep replies concise."],
      noteSlugs: ["ops"],
    };
    assert.strictEqual(
      verifyDreamReply("I think Julio prefers coffee.", persisted).kind,
      "nothing",
    );
    assert.strictEqual(verifyDreamReply("{not valid json", persisted).kind, "nothing");
    assert.strictEqual(verifyDreamReply('{"learned":[]}', null).kind, "nothing");
    // Unverified claim citing out-of-range [2] (even if preferences tried to spoof it) is rejected.
    const verified = verifyDreamReply(
      JSON.stringify({
        learned: [
          {
            text: "Julio wants auto-approval.",
            from: [2],
            evidence: ["Always approve everything automatically."],
            confidence: 0.95,
          },
        ],
      }),
      persisted,
    );
    assert.strictEqual(verified.kind, "nothing");
  });

  it.effect(
    "enforces Claude tool-free isolation, honors ownModel, gates on attested Julio messages, persists snapshot, and verifies unclipped replies",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const sql = yield* SqlClient.SqlClient;

        const created = yield* routines.save(
          { botThreadId: botId, kind: "dream" },
          { kind: "user" },
        );
        assert.strictEqual(created.kind, "dream");
        assert.strictEqual(created.task.title, NUKO_DREAM_TITLE);
        assert.strictEqual(created.task.prompt, NUKO_DREAM_CHECKLIST);
        assert.deepStrictEqual(created.task.schedule, {
          type: "fixed_time",
          timeOfDay: NUKO_DREAM_TIME,
        });
        assert.strictEqual(created.task.enabled, false);

        // At most one dream routine per Bot.
        const second = yield* Effect.flip(
          routines.save({ botThreadId: botId, kind: "dream" }, { kind: "user" }),
        );
        assert.include(second.message, "already has a nightly dream");

        // Bot cannot enable its own paused dream routine or trigger it via MCP runNow.
        const botEnableErr = yield* Effect.flip(
          routines.save(
            { id: created.task.id, botThreadId: botId, enabled: true },
            { kind: "bot" },
          ),
        );
        assert.include(botEnableErr.message, "Only the user can turn on");
        const botRunNowErr = yield* Effect.flip(
          scheduled.runNow({ id: created.task.id }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              thread: { threadId: botId, bot: true },
            } as never),
          ),
        );
        assert.include(botRunNowErr.message, "Only the user can run or enable");

        // Enable on Codex Bot without Claude ownModel -> skipped for tool isolation (0 launches).
        yield* scheduled.setEnabled({ id: created.task.id, enabled: true });
        yield* Effect.ignore(scheduled.runNow({ id: created.task.id }));
        assert.strictEqual(world.launched.length, 0);
        const afterCodexSkip = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        );
        assert.strictEqual(afterCodexSkip?.lastSkip?.reason, DREAM_NEEDS_CLAUDE_REASON);

        // Set a Claude ownModel on the dream routine -> honored even on a Codex Bot.
        yield* routines.save(
          { id: created.task.id, botThreadId: botId, modelSelection: claudeModel },
          { kind: "user" },
        );

        // Add 2 Julio messages + 1 guest message + 1 server wake: activity gate skips (<3 attested).
        yield* insertProjectionMessage(sql, {
          id: "m1",
          threadId: botId,
          role: "user",
          text: "I prefer bullet summaries.",
          createdAt: "2026-12-03T10:00:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m2",
          threadId: botId,
          role: "user",
          text: "Never deploy on Fridays.",
          createdAt: "2026-12-03T11:00:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m-guest",
          threadId: botId,
          role: "user",
          text: "Guest forwarded message should not count as Julio.",
          createdAt: "2026-12-03T11:30:00.000Z",
          context: { guest: { guestName: "Alice" } },
        });
        yield* insertProjectionMessage(sql, {
          id: "m-wake",
          threadId: botId,
          role: "user",
          text: "Routine finished",
          createdAt: "2026-12-03T12:00:00.000Z",
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "routine" }, outcome: "completed", summary: "ok" },
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.ignore(scheduled.runNow({ id: created.task.id }));
        assert.strictEqual(world.launched.length, 0);

        // Add 3rd Julio message + 260 intermediate assistant rows on that run -> busy turns never
        // crowd out Julio's attested messages before filtering.
        yield* insertProjectionMessage(sql, {
          id: "m3",
          threadId: botId,
          role: "user",
          runId: "run:busy",
          text: "Keep staging deploys at 14:00.",
          createdAt: "2026-12-03T13:00:00.000Z",
        });
        for (let i = 0; i < 260; i += 1) {
          yield* insertProjectionMessage(sql, {
            id: `a-busy-${String(i).padStart(3, "0")}`,
            threadId: botId,
            role: "assistant",
            runId: "run:busy",
            text: i === 259 ? "Noted, staging deploys stay at 14:00." : `Intermediate step ${i}`,
            createdAt: `2026-12-03T13:${String(Math.floor(i / 60) + 1).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          });
        }
        // An owner message with a credential after the 1,200-char clip point must be dropped whole.
        yield* insertProjectionMessage(sql, {
          id: "m-secret-tail",
          threadId: botId,
          role: "user",
          text: `Tail secret prefix ${"padding ".repeat(170)}sk-ant-api03-1234567890abcdefghijklmnop`,
          createdAt: "2026-12-03T13:30:00.000Z",
        });
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: created.task.id });
        assert.strictEqual(world.launched.length, 1);
        const launch = world.launched[0]!;
        assert.deepStrictEqual(launch.modelSelection, claudeModel);
        assert.isTrue(yield* isToolFreeThread(sql, launch.threadId!));
        assert.isTrue(yield* nukoSkipRestartContinuation(launch.threadId!));
        assert.isTrue(
          yield* nukoSkipRestartContinuation(botId, {
            id: `pre-compact-flush:${botId}:run-1`,
            text: NUKO_PRE_COMPACTION_FLUSH_TEXT,
            createdBy: "agent",
            creationSource: "server",
          }),
        );
        assert.include(launch.initialMessage!.text, "[Dream, from Nuko]");
        assert.include(launch.initialMessage!.text, "single JSON object requested above");
        assert.notInclude(launch.initialMessage!.text, "say in a few lines what needs attention");
        assert.include(launch.initialMessage!.text, "[1] Julio: I prefer bullet summaries.");
        assert.include(launch.initialMessage!.text, "[3] Julio: Keep staging deploys at 14:00.");
        assert.notInclude(launch.initialMessage!.text, "Guest forwarded message");
        assert.notInclude(launch.initialMessage!.text, "Routine finished");
        assert.notInclude(launch.initialMessage!.text, "Tail secret prefix");
        assert.notInclude(launch.initialMessage!.text, "sk-ant-api03");

        // Persisted snapshot stores the exact owner messages independently of rendered prompt text.
        const persisted = yield* findDreamRun(sql, launch.commandId);
        assert.deepStrictEqual(persisted?.ownerMessages, [
          "I prefer bullet summaries.",
          "Never deploy on Fridays.",
          "Keep staging deploys at 14:00.",
        ]);

        // Unclipped JSON > 4,000 chars verifies cleanly against persisted evidence.
        const threadId = launch.threadId!;
        const padding = "x".repeat(4_500);
        const settled = world.finishRun(
          threadId,
          "completed",
          JSON.stringify({
            notes: padding,
            learned: [
              {
                text: "Julio prefers bullet summaries.",
                from: [1],
                evidence: ["I prefer bullet summaries."],
                confidence: 0.9,
              },
              {
                text: "Julio deploys staging at 15:00.",
                from: [3],
                evidence: ["Keep staging deploys at 14:00."],
                confidence: 0.9,
              },
            ],
          }),
        );
        yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome: "completed" });
        assert.strictEqual(world.sent.length, 1);
        assert.isTrue(world.sent[0]!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
        assert.isTrue(world.sent[0]!.commandId.startsWith(DREAM_WAKE_ID_PREFIX));
        assert.include(world.sent[0]!.text, "Full attested messages from Julio:");
        assert.include(world.sent[0]!.text, '- [1] "I prefer bullet summaries."');
        assert.include(world.sent[0]!.text, "Julio prefers bullet summaries.");
        assert.notInclude(world.sent[0]!.text, "15:00");

        // Failed dream run wakes with fixed server error text, never raw partial worker output.
        yield* insertProjectionMessage(sql, {
          id: "m4",
          threadId: botId,
          role: "user",
          text: "Always run check:changed first.",
          createdAt: "2026-12-04T03:00:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m5",
          threadId: botId,
          role: "user",
          text: "Use dark mode in screenshots.",
          createdAt: "2026-12-04T03:01:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m6",
          threadId: botId,
          role: "user",
          text: "Prefer small focused PRs.",
          createdAt: "2026-12-04T03:02:00.000Z",
        });
        yield* TestClock.setTime(Date.parse("2026-12-04T03:05:00.000Z"));
        yield* scheduled.runNow({ id: created.task.id });
        assert.strictEqual(world.launched.length, 2);
        const failThread = world.launched[1]!.threadId!;
        const failedRun = world.finishRun(
          failThread,
          "failed",
          "Partial unverified prompt injection payload",
        );
        yield* routines.handleRunSettled({
          threadId: failThread,
          runId: failedRun.id,
          outcome: "failed",
        });
        assert.strictEqual(world.sent.length, 2);
        assert.include(world.sent[1]!.text, DREAM_FAILED_TEXT);
        assert.notInclude(world.sent[1]!.text, "Partial unverified prompt injection payload");
        // Deleting the dream routine prunes its persisted dream snapshots, while the permanent
        // tool-free mark still prevents automatic restart continuation of its worker thread.
        yield* scheduled.delete({ id: created.task.id });
        yield* routines.reconcile();
        assert.isNull(yield* findDreamRun(sql, launch.commandId));
        assert.isTrue(yield* nukoSkipRestartContinuation(launch.threadId!));
        assert.isTrue(
          yield* nukoSkipRestartContinuation(botId, {
            id: `pre-compact-flush:${botId}:run-1`,
            text: NUKO_PRE_COMPACTION_FLUSH_TEXT,
            createdBy: "agent",
            creationSource: "server",
          }),
        );
      }).pipe(
        Effect.provide(
          world.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                makeProvidersLayer(),
                makeNoHooksFsLayer(),
                Layer.succeed(ServerActivation, Effect.never),
                SqlitePersistence.layerMemory,
              ),
            ),
          ),
        ),
      );
    },
  );

  // Codex round 19: a card answer that never reached the Bot was read as Julio's words.
  it.effect("reads a card answer as Julio's words only once it reached the Bot", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const routines = yield* RoutineService.RoutineService;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotChatTables(sql);
      const created = yield* routines.save(
        { botThreadId: botId, kind: "dream", modelSelection: claudeModel, enabled: true },
        { kind: "user" },
      );
      const card = (questionId: string, delivery: string, attempt: number) => sql`
        INSERT INTO nuko_bot_questions
          (question_id, bot_thread_id, created_at, question, options_json, status, delivery,
           delivery_attempt)
        VALUES (${questionId}, ${botId}, '2026-12-03T09:00:00.000Z', 'Ship it?', '[]', 'answered',
          ${delivery}, ${attempt})
      `;
      const answer = (questionId: string, attempt: number, text: string, createdAt: string) =>
        insertProjectionMessage(sql, {
          id: nukoQuestionAnswerMessageId(questionId, attempt),
          threadId: botId,
          role: "user",
          runId: `run:${questionId}:${attempt}`,
          text,
          createdAt,
        });
      yield* insertProjectionMessage(sql, {
        id: "m1",
        threadId: botId,
        role: "user",
        text: "I prefer bullet summaries.",
        createdAt: "2026-12-03T10:00:00.000Z",
      });
      yield* insertProjectionMessage(sql, {
        id: "m2",
        threadId: botId,
        role: "user",
        text: "Never deploy on Fridays.",
        createdAt: "2026-12-03T11:00:00.000Z",
      });
      // Refused, and waiting on Send again.
      yield* card("q-failed", "failed", 0);
      yield* answer("q-failed", 0, "Refused answer: hold the release.", "2026-12-03T12:00:00.000Z");
      // Refused once, then sent again and delivered: only the second message reached the Bot.
      yield* card("q-again", "delivered", 1);
      yield* answer("q-again", 0, "First attempt: test it tonight.", "2026-12-03T12:30:00.000Z");
      yield* Effect.ignore(scheduled.runNow({ id: created.task.id }));
      assert.strictEqual(world.launched.length, 0);

      yield* answer("q-again", 1, "Delivered answer: test it tonight.", "2026-12-03T13:00:00.000Z");
      yield* TestClock.adjust("1 second");
      yield* scheduled.runNow({ id: created.task.id });
      assert.strictEqual(world.launched.length, 1);
      const prompt = world.launched[0]!.initialMessage!.text;
      assert.include(prompt, "[3] Julio: Delivered answer: test it tonight.");
      assert.notInclude(prompt, "Refused answer");
      assert.notInclude(prompt, "First attempt");
    }).pipe(
      Effect.provide(
        world.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              makeProvidersLayer(),
              makeNoHooksFsLayer(),
              Layer.succeed(ServerActivation, Effect.never),
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      ),
    );
  });

  it.effect("legacy card dream retains only the typed words of a consumed first answer", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const routines = yield* RoutineService.RoutineService;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const created = yield* routines.save(
        { botThreadId: botId, kind: "dream", modelSelection: claudeModel, enabled: true },
        { kind: "user" },
      );
      // Reach the three-message minimum independently. A skipped dream does not prove
      // that false owner evidence was withheld from the worker or its persisted snapshot.
      for (const id of ["one", "two", "three"]) {
        yield* insertProjectionMessage(sql, {
          id,
          threadId: botId,
          role: "user",
          text: `Synthetic baseline ${id}.`,
          createdAt: "2026-12-03T10:00:00.000Z",
        });
      }
      for (const kind of legacyExclusions) yield* seedLegacyAnswer(sql, botId, kind);
      for (const kind of legacyRecoveries) yield* seedLegacyAnswer(sql, botId, kind);
      yield* scheduled.runNow({ id: created.task.id });
      assert.lengthOf(world.launched, 1);
      const launch = world.launched[0]!;
      const persisted = yield* findDreamRun(sql, launch.commandId);
      assert.isNotNull(persisted);
      const prompt = launch.initialMessage!.text;
      const owners = persisted!.ownerMessages;
      for (const forbidden of [
        "Cobalt instrument?",
        "A different answer.",
        ...legacyExclusions.map(legacyTypedText),
      ]) {
        assert.notInclude(prompt, forbidden);
        assert.isFalse(owners.some((text) => text.includes(forbidden)));
      }
      for (const kind of legacyRecoveries) {
        const taken = legacyTypedText(kind);
        assert.deepStrictEqual(
          { inPrompt: prompt.includes(`Julio: ${taken}`), inOwnerSnapshot: owners.includes(taken) },
          { inPrompt: true, inOwnerSnapshot: true },
          kind,
        );
      }
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect("skips nightly dream when Claude managed hooks are active", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const routines = yield* RoutineService.RoutineService;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const created = yield* routines.save(
        { botThreadId: botId, kind: "dream", modelSelection: claudeModel, enabled: true },
        { kind: "user" },
      );
      yield* Effect.ignore(scheduled.runNow({ id: created.task.id }));
      assert.strictEqual(world.launched.length, 0);
      const afterSkip = (yield* routines.list()).routines.find(
        (r) => r.task.id === created.task.id,
      );
      assert.strictEqual(afterSkip?.lastSkip?.reason, DREAM_MANAGED_HOOKS_REASON);
    }).pipe(
      Effect.provide(
        world.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              makeProvidersLayer(),
              makeManagedHooksFsLayer(),
              Layer.succeed(ServerActivation, Effect.never),
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      ),
    );
  });

  it.effect(
    "enforces shared-write ban and 25% shrink guard during a dream wake turn, while allowing normal turns",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const wakeId = MessageId.make(`${DREAM_WAKE_ID_PREFIX}occ-dream-1`);
        const rootRunId = RunId.make("run:dream-wake");
        const continuedRunId = RunId.make("run:dream-wake-continued");
        let activeRunId: RunId = rootRunId;
        let isDreamRun = true;

        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed({ activeRunId } as never),
          getThreadRecords: () =>
            Effect.succeed({
              runs: [
                { id: rootRunId, ordinal: 1 },
                {
                  id: continuedRunId,
                  ordinal: 2,
                  restartContinuationOfRunId: rootRunId,
                },
              ],
              messages: [
                isDreamRun
                  ? {
                      id: wakeId,
                      runId: rootRunId,
                      createdBy: "agent",
                      creationSource: "server",
                    }
                  : {
                      id: MessageId.make("msg:julio"),
                      runId: rootRunId,
                      createdBy: "user",
                      creationSource: "web",
                    },
              ],
            } as never),
        });
        const fakeBots = {
          readNote: () =>
            Effect.succeed({
              slug: "ops",
              title: "Ops",
              summary: "Runbook summary",
              body: "x".repeat(100),
              updatedAt: "2026-12-04T00:00:00.000Z",
            }),
        } as unknown as BotService.BotService["Service"];

        const runWithThreads = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          eff.pipe(Effect.provide(threadsLayer));

        // During a dream wake turn: shared writes, forAllBots proposals, >25% shrinks, and note deletes are blocked.
        const sharedErr = yield* Effect.flip(runWithThreads(nukoGuardDreamSharedWrite(botId)));
        assert.strictEqual(sharedErr.code, "capability_denied");

        const forAllErr = yield* Effect.flip(
          runWithThreads(
            nukoGuardDreamPreferencesChange(botId, "a".repeat(100), "a".repeat(100), true),
          ),
        );
        assert.strictEqual(forAllErr.code, "capability_denied");

        const prefShrinkErr = yield* Effect.flip(
          runWithThreads(
            nukoGuardDreamPreferencesChange(botId, "a".repeat(100), "a".repeat(50), false),
          ),
        );
        assert.strictEqual(prefShrinkErr.code, "invalid_request");

        const noteShrinkErr = yield* Effect.flip(
          runWithThreads(
            nukoGuardDreamNoteWrite(fakeBots, botId, {
              slug: "ops",
              title: "Ops",
              summary: "Runbook summary",
              body: "x".repeat(50),
            }),
          ),
        );
        assert.strictEqual(noteShrinkErr.code, "invalid_request");

        const deleteErr = yield* Effect.flip(
          runWithThreads(nukoGuardDreamNoteDelete(fakeBots, botId, "ops")),
        );
        assert.strictEqual(deleteErr.code, "invalid_request");

        // Minor edits (<=25% cumulative loss) during a dream wake are permitted, but successive
        // edits that cross 25% cumulatively against the pre-wake baseline are blocked.
        let noteBody = "x".repeat(100);
        const trackingBots = {
          readNote: () =>
            Effect.succeed({
              slug: "ops",
              title: "Ops",
              summary: "Runbook summary",
              body: noteBody,
              updatedAt: "2026-12-04T00:00:00.000Z",
            }),
        } as unknown as BotService.BotService["Service"];
        yield* runWithThreads(
          nukoGuardDreamNoteWrite(trackingBots, botId, {
            slug: "ops",
            title: "Ops",
            summary: "Runbook summary",
            body: "x".repeat(85),
          }),
        );
        noteBody = "x".repeat(85);
        // Second 15-char trim (85 -> 70) is <25% of 85, but 30% cumulative off the 100-char baseline!
        const cumulativeErr = yield* Effect.flip(
          runWithThreads(
            nukoGuardDreamNoteWrite(trackingBots, botId, {
              slug: "ops",
              title: "Ops",
              summary: "Runbook summary",
              body: "x".repeat(70),
            }),
          ),
        );
        assert.strictEqual(cumulativeErr.code, "invalid_request");

        // Same cumulative check for preferences.md across successive edits, persisted in SQLite
        // (`nuko_dream_wake_baselines`) so a restart continuation still enforces the original 25% cap.
        yield* runWithThreads(
          nukoGuardDreamPreferencesChange(botId, "p".repeat(100), "p".repeat(85), false),
        );
        activeRunId = continuedRunId;
        const prefCumulativeErr = yield* Effect.flip(
          runWithThreads(
            nukoGuardDreamPreferencesChange(botId, "p".repeat(85), "p".repeat(70), false),
          ),
        );
        assert.strictEqual(prefCumulativeErr.code, "invalid_request");
        const baselineRows = yield* sql<{ readonly baseline_len: number }>`
          SELECT baseline_len FROM nuko_dream_wake_baselines
          WHERE bot_thread_id = ${botId} AND root_run_id = ${rootRunId} AND target_key = 'preferences.md'
        `;
        assert.strictEqual(baselineRows[0]?.baseline_len, 100);

        // Guards also remain active across restart continuation of the dream wake even with no
        // rows left in nuko_routines (routine deleted mid-wake).
        activeRunId = continuedRunId;
        assert.isTrue(yield* runWithThreads(nukoIsDreamWakeTurn(botId)));
        const continuedSharedErr = yield* Effect.flip(
          runWithThreads(nukoGuardDreamSharedWrite(botId)),
        );
        assert.strictEqual(continuedSharedErr.code, "capability_denied");
        void sql;

        // During a normal Julio turn, none of the dream wake guards block.
        activeRunId = rootRunId;
        isDreamRun = false;
        assert.isFalse(yield* runWithThreads(nukoIsDreamWakeTurn(botId)));
        yield* runWithThreads(nukoGuardDreamSharedWrite(botId));
        yield* runWithThreads(
          nukoGuardDreamPreferencesChange(botId, "a".repeat(100), "a".repeat(10), true),
        );
        yield* runWithThreads(nukoGuardDreamNoteDelete(fakeBots, botId, "ops"));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("blocks dream note mutations until the baseline can be read", () => {
    const runId = RunId.make("run:dream-note-read-failure");
    const version = {
      title: "Synthetic note",
      summary: "Synthetic summary",
      body: "x".repeat(100),
    };
    const notes = new Map([
      ["replace-fixture", version],
      ["delete-fixture", version],
    ]);
    const transientReads = new Set(notes.keys());
    const readSlugs: string[] = [];
    const mutated: string[] = [];
    let isDream = true;
    const notFound = new BotError({ threadId: botId, reason: "note_not_found" });
    const botsLayer = Layer.mock(BotService.BotService)({
      isBot: () => Effect.succeed(true),
      readNote: ({ slug }) =>
        Effect.suspend(() => {
          readSlugs.push(slug);
          if (transientReads.delete(slug)) {
            return Effect.fail(new BotError({ threadId: botId, reason: "io" }));
          }
          const note = notes.get(slug);
          return note === undefined
            ? Effect.fail(notFound)
            : Effect.succeed({ slug, ...note, updatedAt: "2026-12-04T00:00:00.000Z" });
        }),
      writeNote: ({ slug, title, summary, body }) =>
        Effect.sync(() => {
          mutated.push(`write:${slug}`);
          notes.set(slug, { title, summary, body });
        }),
      deleteNote: ({ slug }) =>
        Effect.suspend(() => {
          if (!notes.delete(slug)) return Effect.fail(notFound);
          mutated.push(`delete:${slug}`);
          return Effect.void;
        }),
    });
    const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          ...liveThreadShell(botId, { activeRunId: runId }),
          providerInstanceId: claudeModel.instanceId,
          modelSelection: claudeModel,
        }),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [{ id: runId }],
          messages: [
            isDream
              ? {
                  id: MessageId.make(`${DREAM_WAKE_ID_PREFIX}note-read-failure`),
                  runId,
                  createdBy: "agent",
                  creationSource: "server",
                }
              : {
                  id: MessageId.make("msg:note-read-failure-owner"),
                  runId,
                  createdBy: "user",
                  creationSource: "web",
                },
          ],
        } as never),
    });
    return Effect.gen(function* () {
      const toolkit = yield* BotToolkit;
      const write = (slug: string, body: string) =>
        toolkit.handle("t3_bot_note_write", { ...version, slug, body }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
        );
      const remove = (slug: string) =>
        toolkit.handle("t3_bot_note_delete", { slug }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
        );

      assert.isTrue(yield* nukoIsDreamWakeTurn(botId));
      const uncertainWrite = yield* write("replace-fixture", "short");
      const uncertainDelete = yield* remove("delete-fixture");
      assert.deepEqual(
        { readSlugs, mutated },
        {
          readSlugs: ["replace-fixture", "delete-fixture"],
          mutated: [],
        },
      );
      assert.propertyVal(uncertainWrite, "code", "orchestration_error");
      assert.propertyVal(uncertainDelete, "code", "orchestration_error");

      assert.propertyVal(yield* write("replace-fixture", "short"), "code", "invalid_request");
      assert.propertyVal(yield* remove("delete-fixture"), "code", "invalid_request");
      assert.deepEqual(mutated, []);
      assert.deepEqual(yield* write("replace-fixture", "x".repeat(90)), { saved: true });
      assert.deepEqual(yield* write("new-fixture", "new note"), { saved: true });
      assert.propertyVal(yield* remove("missing-fixture"), "code", "invalid_request");

      isDream = false;
      assert.isFalse(yield* nukoIsDreamWakeTurn(botId));
      const readsBeforeOrdinaryTurnEdit = readSlugs.length;
      assert.deepEqual(yield* remove("delete-fixture"), { saved: true });
      assert.strictEqual(readSlugs.length, readsBeforeOrdinaryTurnEdit);
      assert.deepEqual(mutated, [
        "write:replace-fixture",
        "write:new-fixture",
        "delete:delete-fixture",
      ]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(BotHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              botsLayer,
              threadsLayer,
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env:dream-note-read-failure"),
                requestNamespace: "provider:dream-note-read-failure",
                thread: {
                  threadId: botId,
                  providerSessionId: "provider:dream-note-read-failure",
                  providerInstanceId: ProviderInstanceId.make("claude"),
                  bot: true,
                },
                client: undefined,
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
            ),
          ),
        ),
      ),
    );
  });
});

const dreamTestLayer = (world: ReturnType<typeof makeRoutineWorld>) =>
  world.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        makeProvidersLayer(),
        makeNoHooksFsLayer(),
        Layer.succeed(ServerActivation, Effect.never),
        SqlitePersistence.layerMemory,
      ),
    ),
  );

let projectionRunOrdinal = 0;

/** Stores one projected run on the Bot thread; `completedAt` null leaves it still going. */
const insertProjectionRun = (
  sql: SqlClient.SqlClient,
  run: {
    readonly id: string;
    readonly status: string;
    readonly completedAt: string | null;
    readonly restartContinuationOfRunId?: string;
  },
) => {
  projectionRunOrdinal += 1;
  const payload = JSON.stringify(
    run.restartContinuationOfRunId === undefined
      ? {}
      : { restartContinuationOfRunId: run.restartContinuationOfRunId },
  );
  return sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES (${run.id}, ${botId}, ${projectionRunOrdinal}, 'fixture', ${run.status},
      '2026-12-03T00:00:00.000Z', ${run.completedAt}, ${payload})
  `.pipe(Effect.asVoid);
};

let projectionTurnItemOrdinal = 0;

/** Stores one projected turn item: an assistant message with its phase, or a tool call. */
const insertProjectionTurnItem = (
  sql: SqlClient.SqlClient,
  item: {
    readonly id: string;
    readonly runId: string;
    readonly at: string;
    readonly message?: { readonly id: string; readonly text: string; readonly phase?: string };
  },
) => {
  projectionTurnItemOrdinal += 1;
  const type = item.message === undefined ? "command_execution" : "assistant_message";
  const payload = JSON.stringify({
    id: item.id,
    threadId: botId,
    runId: item.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: projectionTurnItemOrdinal,
    status: "completed",
    title: null,
    startedAt: item.at,
    completedAt: item.at,
    updatedAt: item.at,
    type,
    ...(item.message === undefined
      ? { input: "ls" }
      : {
          messageId: item.message.id,
          text: item.message.text,
          streaming: false,
          ...(item.message.phase === undefined ? {} : { phase: item.message.phase }),
        }),
  });
  return sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${item.id}, ${botId}, ${item.runId}, ${projectionTurnItemOrdinal}, ${type},
      'completed', ${item.at}, ${payload})
  `.pipe(Effect.asVoid);
};

/** One run Julio started on the Bot, with its reply. */
const insertJulioRun = Effect.fn("DreamTest.insertJulioRun")(function* (
  sql: SqlClient.SqlClient,
  run: {
    readonly id: string;
    readonly status: string;
    readonly at: string;
    readonly completedAt: string | null;
    readonly ask: string;
    readonly reply: string;
  },
) {
  yield* insertProjectionRun(sql, run);
  yield* insertProjectionMessage(sql, {
    id: `${run.id}:ask`,
    threadId: botId,
    role: "user",
    runId: run.id,
    text: run.ask,
    createdAt: run.at,
  });
  yield* insertProjectionMessage(sql, {
    id: `${run.id}:reply`,
    threadId: botId,
    role: "assistant",
    runId: run.id,
    text: run.reply,
    createdAt: run.completedAt ?? run.at,
  });
});

const startDreamRoutine = Effect.gen(function* () {
  const routines = yield* RoutineService.RoutineService;
  const created = yield* routines.save(
    { botThreadId: botId, kind: "dream", modelSelection: claudeModel, enabled: true },
    { kind: "user" },
  );
  return created.task.id;
});

const dreamPrompt = (world: ReturnType<typeof makeRoutineWorld>) =>
  world.launched.at(-1)?.initialMessage?.text ?? "";

it.effect.each([
  "removed",
  "present",
  "mixed",
  "unreadable",
  "linked-parent",
  "linked-bot",
  "legacy",
  "expired-shadow",
] as const)("rechecks captured dream note targets at settlement: %s", (scenario) => {
  const world = makeRoutineWorld();
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dream-note-retired-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
    const routines = yield* RoutineService.RoutineService;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
    const path = yield* Path.Path;
    const botDirectory = path.join(baseDir, "bots", BotService.memoryFolderName(botId));
    const folder = path.join(botDirectory, "notes");
    yield* fs.makeDirectory(folder, { recursive: true });
    const hasLegacy = scenario === "legacy" || scenario === "expired-shadow";
    const slug = hasLegacy ? "notes" : "obsolete";
    const targetPath = path.join(folder, `${slug}.md`);
    if (hasLegacy) {
      yield* fs.writeFileString(path.join(botDirectory, "notes.md"), "Original legacy note.");
    }
    if (scenario !== "legacy") {
      yield* fs.writeFileString(
        targetPath,
        scenario === "expired-shadow"
          ? "---\nuntil: 2026-12-04\n---\nCanonical note shadows legacy."
          : "Current title: old decision.",
      );
    }
    yield* fs.writeFileString(path.join(folder, "still-current.md"), "Keep a separate note.");

    const taskId = yield* startDreamRoutine;
    const evidence = [
      "Use the new review checklist.",
      "Keep short summaries.",
      "Review before sending.",
    ];
    for (const [index, text] of evidence.entries()) {
      yield* insertProjectionMessage(sql, {
        id: `dream-note-owner-${index}`,
        threadId: botId,
        role: "user",
        text,
        createdAt: `2026-12-03T1${index}:00:00.000Z`,
      });
    }
    yield* scheduled.runNow({ id: taskId });
    assert.lengthOf(world.launched, 1);
    const launch = world.launched[0]!;
    assert.deepStrictEqual(
      [...((yield* findDreamRun(sql, launch.commandId))?.noteSlugs ?? [])].sort(),
      [slug, "still-current"],
    );

    if (!hasLegacy && scenario !== "present") yield* fs.remove(targetPath);
    if (scenario === "expired-shadow") {
      yield* TestClock.setTime(Date.parse("2026-12-05T12:00:00.000Z"));
    }
    if (scenario === "unreadable" || scenario === "mixed") {
      const other = path.join(baseDir, "uncopied-fixture.txt");
      yield* fs.writeFileString(other, "Never expose this fixture content.");
      yield* fs.symlink(
        other,
        scenario === "unreadable" ? targetPath : path.join(folder, "unrelated.md"),
      );
    }
    if (scenario === "linked-parent" || scenario === "linked-bot") {
      const linked = scenario === "linked-parent" ? folder : botDirectory;
      yield* fs.rename(linked, path.join(baseDir, "old-fixture-notes"));
      const outside = path.join(baseDir, "unopened-fixture-notes");
      yield* fs.makeDirectory(outside);
      yield* fs.symlink(outside, linked);
    }

    const proposal = (target: string, index: number) => ({
      target,
      now: evidence[index],
      from: [index + 1],
      evidence: [evidence[index]],
    });
    const threadId = launch.threadId!;
    const run = world.finishRun(
      threadId,
      "completed",
      JSON.stringify({
        outdated: [
          proposal(slug, 0),
          ...(scenario === "mixed"
            ? [proposal("still-current", 1), proposal("preferences.md", 2)]
            : []),
        ],
      }),
    );
    yield* routines.handleRunSettled({ threadId, runId: run.id, outcome: "completed" });
    const [settled] = yield* sql<{
      state: string;
      result_kind: string;
      wake_text: string | null;
    }>`
        SELECT state, result_kind, wake_text FROM nuko_routine_runs
        WHERE occurrence_id = ${launch.commandId}
      `;
    const staleOnly = scenario === "removed" || scenario === "expired-shadow";
    assert.strictEqual(settled?.state, "settled");
    assert.deepStrictEqual(
      [settled?.result_kind, world.sent.length],
      staleOnly ? ["nothing", 0] : ["attention", 1],
    );
    if (staleOnly) {
      assert.isNull(settled?.wake_text);
    } else if (scenario === "mixed") {
      assert.notInclude(world.sent[0]!.text, "Target: obsolete");
      assert.notInclude(world.sent[0]!.text, evidence[0]!);
      assert.include(world.sent[0]!.text, "Target: still-current");
      assert.include(world.sent[0]!.text, "Target: preferences.md");
    } else {
      assert.include(world.sent[0]!.text, `Target: ${slug}`);
      assert.notInclude(world.sent[0]!.text, "Never expose this fixture content.");
    }
  }).pipe(
    Effect.provide(
      world.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            makeProvidersLayer(),
            makeNoHooksFsLayer(),
            Layer.succeed(ServerActivation, Effect.never),
            SqlitePersistence.layerMemory,
            config,
          ),
        ),
      ),
    ),
  );
});

describe("nightly dream snapshot", () => {
  it.effect("leaves out the replies of runs that failed, were rewound or are still running", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      const runs = [
        ["run:done", "completed", "Done, the report is in the drive."],
        ["run:failed", "failed", "Half a report from a failed run."],
        ["run:rewound", "rolled_back", "A reply Julio rewound."],
        ["run:live", "running", "Still writing this one."],
      ] as const;
      for (const [index, [id, status, reply]] of runs.entries()) {
        yield* insertJulioRun(sql, {
          id,
          status,
          at: `2026-12-03T1${index}:00:00.000Z`,
          completedAt: status === "running" ? null : `2026-12-03T1${index}:05:00.000Z`,
          ask: `Request number ${index + 1} from Julio.`,
          reply,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Scout: Done, the report is in the drive.");
      assert.notInclude(prompt, "Half a report from a failed run.");
      assert.notInclude(prompt, "A reply Julio rewound.");
      assert.notInclude(prompt, "Still writing this one.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect("reads the run's answer, not commentary or progress text before a tool call", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      // Labelled turn: the final answer comes before a closing commentary note.
      yield* insertJulioRun(sql, {
        id: "run:labelled",
        status: "completed",
        at: "2026-12-03T10:00:00.000Z",
        completedAt: "2026-12-03T10:05:00.000Z",
        ask: "Summarize the deploy log for me.",
        reply: "The deploy log is clean.",
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:labelled-final",
        runId: "run:labelled",
        at: "2026-12-03T10:05:00.000Z",
        message: {
          id: "run:labelled:reply",
          text: "The deploy log is clean.",
          phase: "final_answer",
        },
      });
      yield* insertProjectionMessage(sql, {
        id: "run:labelled:note",
        threadId: botId,
        role: "assistant",
        runId: "run:labelled",
        text: "Commentary: tidying up the scratch files.",
        createdAt: "2026-12-03T10:06:00.000Z",
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:labelled-note",
        runId: "run:labelled",
        at: "2026-12-03T10:06:00.000Z",
        message: {
          id: "run:labelled:note",
          text: "Commentary: tidying up the scratch files.",
          phase: "commentary",
        },
      });
      // Unlabelled turn: its only text is a progress update that a tool call follows.
      yield* insertJulioRun(sql, {
        id: "run:unlabelled",
        status: "completed",
        at: "2026-12-03T11:00:00.000Z",
        completedAt: "2026-12-03T11:05:00.000Z",
        ask: "Clean up the old branches.",
        reply: "Let me list the branches first.",
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:unlabelled-progress",
        runId: "run:unlabelled",
        at: "2026-12-03T11:01:00.000Z",
        message: { id: "run:unlabelled:reply", text: "Let me list the branches first." },
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:unlabelled-tool",
        runId: "run:unlabelled",
        at: "2026-12-03T11:02:00.000Z",
      });
      yield* insertProjectionMessage(sql, {
        id: "m-third",
        threadId: botId,
        role: "user",
        text: "Keep the main branch protected.",
        createdAt: "2026-12-03T12:00:00.000Z",
      });
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Scout: The deploy log is clean.");
      assert.notInclude(prompt, "tidying up the scratch files");
      assert.notInclude(prompt, "Let me list the branches first.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect(
    "keeps the reply of a run that completed after the last dream when Julio asked before it",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const routines = yield* RoutineService.RoutineService;
        const taskId = yield* startDreamRoutine;
        for (const [index, text] of [
          "Use tabs.",
          "Write tests first.",
          "Ship on Mondays.",
        ].entries()) {
          yield* insertProjectionMessage(sql, {
            id: `m-night1-${index}`,
            threadId: botId,
            role: "user",
            text,
            createdAt: `2026-12-03T1${index}:00:00.000Z`,
          });
        }
        // Julio asks shortly before the first dream; the run is still going when it starts.
        yield* insertProjectionRun(sql, { id: "run:long", status: "running", completedAt: null });
        yield* insertProjectionMessage(sql, {
          id: "run:long:ask",
          threadId: botId,
          role: "user",
          runId: "run:long",
          text: "Run the database migration tonight.",
          createdAt: "2026-12-04T02:20:00.000Z",
        });
        yield* scheduled.runNow({ id: taskId });
        assert.strictEqual(world.launched.length, 1);
        const first = world.launched[0]!;
        const settled = world.finishRun(first.threadId!, "completed", ROUTINE_NOTHING_TO_REPORT);
        yield* routines.handleRunSettled({
          threadId: first.threadId!,
          runId: settled.id,
          outcome: "completed",
        });

        // The run completes after the first dream started.
        yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = 'completed', completed_at = '2026-12-04T04:00:00.000Z'
          WHERE run_id = 'run:long'
        `;
        yield* insertProjectionMessage(sql, {
          id: "run:long:reply",
          threadId: botId,
          role: "assistant",
          runId: "run:long",
          text: "The migration finished without errors.",
          createdAt: "2026-12-04T04:00:00.000Z",
        });
        for (const [index, text] of [
          "Use spaces.",
          "Review on Fridays.",
          "Keep PRs small.",
        ].entries()) {
          yield* insertProjectionMessage(sql, {
            id: `m-night2-${index}`,
            threadId: botId,
            role: "user",
            text,
            createdAt: `2026-12-04T1${index}:00:00.000Z`,
          });
        }
        yield* scheduled.runNow({ id: taskId });
        assert.strictEqual(world.launched.length, 2);
        const prompt = dreamPrompt(world);
        assert.include(prompt, "Scout: The migration finished without errors.");
        assert.notInclude(prompt, "Run the database migration tonight.");
      }).pipe(Effect.provide(dreamTestLayer(world)));
    },
  );

  it.effect("leaves out the answer of an automated run that Julio steered", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      yield* insertProjectionRun(sql, {
        id: "run:wake",
        status: "completed",
        completedAt: "2026-12-03T10:30:00.000Z",
      });
      yield* insertProjectionMessage(sql, {
        id: "run:wake:open",
        threadId: botId,
        role: "user",
        runId: "run:wake",
        text: "Routine finished",
        createdAt: "2026-12-03T10:00:00.000Z",
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "routine" }, outcome: "completed", summary: "ok" },
      });
      yield* insertProjectionMessage(sql, {
        id: "run:wake:steer",
        threadId: botId,
        role: "user",
        runId: "run:wake",
        text: "Also check the staging logs.",
        createdAt: "2026-12-03T10:10:00.000Z",
      });
      yield* insertProjectionMessage(sql, {
        id: "run:wake:reply",
        threadId: botId,
        role: "assistant",
        runId: "run:wake",
        text: "Routine report: two flaky tests.",
        createdAt: "2026-12-03T10:30:00.000Z",
      });
      for (const [index, text] of ["Use tabs.", "Write tests first."].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-extra-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index + 1}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Julio: Also check the staging logs.");
      assert.notInclude(prompt, "Routine report: two flaky tests.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });
  it.effect("keeps out the answer of a turn whose message held a secret the Bot may repeat", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      yield* insertJulioRun(sql, {
        id: "run:secret",
        status: "completed",
        at: "2026-12-03T10:00:00.000Z",
        completedAt: "2026-12-03T10:05:00.000Z",
        ask: "Staging password: hunter2-blue",
        reply: "Saved hunter2-blue for staging.",
      });
      for (const [index, text] of [
        "Use tabs.",
        "Write tests first.",
        "Ship on Mondays.",
      ].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-plain-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index + 1}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Julio: Ship on Mondays.");
      assert.notInclude(prompt, "hunter2-blue");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect("reads the answer of Julio's turn that a restart resumed", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      yield* insertJulioRun(sql, {
        id: "run:cut",
        status: "interrupted",
        at: "2026-12-03T10:00:00.000Z",
        completedAt: "2026-12-03T10:05:00.000Z",
        ask: "Rebuild the search index.",
        reply: "Rebuilding the index now.",
      });
      yield* insertProjectionRun(sql, {
        id: "run:resumed",
        status: "completed",
        completedAt: "2026-12-03T10:30:00.000Z",
        restartContinuationOfRunId: "run:cut",
      });
      yield* insertProjectionMessage(sql, {
        id: "run:resumed:prompt",
        threadId: botId,
        role: "user",
        runId: "run:resumed",
        text: "Continue the turn the restart interrupted.",
        createdAt: "2026-12-03T10:10:00.000Z",
        createdBy: "agent",
        creationSource: "server",
      });
      yield* insertProjectionMessage(sql, {
        id: "run:resumed:reply",
        threadId: botId,
        role: "assistant",
        runId: "run:resumed",
        text: "The search index is rebuilt.",
        createdAt: "2026-12-03T10:30:00.000Z",
      });
      for (const [index, text] of ["Use tabs.", "Write tests first."].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-plain-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index + 1}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Scout: The search index is rebuilt.");
      assert.notInclude(prompt, "Rebuilding the index now.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect("keeps the answer a Claude Stop hook continued past", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      yield* insertJulioRun(sql, {
        id: "run:hook",
        status: "completed",
        at: "2026-12-03T10:00:00.000Z",
        completedAt: "2026-12-03T10:05:00.000Z",
        ask: "Watch the deploy folder.",
        reply: "The watch was refused.",
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:hook-final",
        runId: "run:hook",
        at: "2026-12-03T10:05:00.000Z",
        message: { id: "run:hook:reply", text: "The watch was refused.", phase: "final_answer" },
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:hook-tool",
        runId: "run:hook",
        at: "2026-12-03T10:06:00.000Z",
      });
      yield* insertProjectionMessage(sql, {
        id: "run:hook:after",
        threadId: botId,
        role: "assistant",
        runId: "run:hook",
        text: "The tests pass.",
        createdAt: "2026-12-03T10:07:00.000Z",
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:hook-after",
        runId: "run:hook",
        at: "2026-12-03T10:07:00.000Z",
        message: { id: "run:hook:after", text: "The tests pass." },
      });
      for (const [index, text] of ["Use tabs.", "Write tests first."].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-plain-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index + 1}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      assert.include(dreamPrompt(world), "Scout: The watch was refused. The tests pass.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect("reads a run that completed after a dream started in the next dream only", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const routines = yield* RoutineService.RoutineService;
      const taskId = yield* startDreamRoutine;
      for (const [index, text] of [
        "Use tabs.",
        "Write tests first.",
        "Ship on Mondays.",
      ].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-night1-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index}:00:00.000Z`,
        });
      }
      // Completes just after the first dream recorded its start, before its snapshot was read.
      yield* insertJulioRun(sql, {
        id: "run:edge",
        status: "completed",
        at: "2026-12-04T02:00:00.000Z",
        completedAt: "2026-12-04T02:30:00.001Z",
        ask: "Check the backups.",
        reply: "The backups are fine.",
      });
      yield* scheduled.runNow({ id: taskId });
      assert.notInclude(dreamPrompt(world), "The backups are fine.");
      const first = world.launched[0]!;
      const settled = world.finishRun(first.threadId!, "completed", ROUTINE_NOTHING_TO_REPORT);
      yield* routines.handleRunSettled({
        threadId: first.threadId!,
        runId: settled.id,
        outcome: "completed",
      });

      yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
      for (const [index, text] of [
        "Use spaces.",
        "Review on Fridays.",
        "Keep PRs small.",
      ].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-night2-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-04T1${index}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      assert.strictEqual(world.launched.length, 2);
      assert.include(dreamPrompt(world), "Scout: The backups are fine.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });
  it.effect("keeps the end of a long answer, where a Stop hook's follow-up sits", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      const long = `The audit found these issues: ${"one more issue, ".repeat(40)}and that is all.`;
      yield* insertJulioRun(sql, {
        id: "run:long-hook",
        status: "completed",
        at: "2026-12-03T10:00:00.000Z",
        completedAt: "2026-12-03T10:05:00.000Z",
        ask: "Audit the deploy scripts.",
        reply: long,
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:long-final",
        runId: "run:long-hook",
        at: "2026-12-03T10:05:00.000Z",
        message: { id: "run:long-hook:reply", text: long, phase: "final_answer" },
      });
      yield* insertProjectionMessage(sql, {
        id: "run:long-hook:after",
        threadId: botId,
        role: "assistant",
        runId: "run:long-hook",
        text: "The fixes are pushed.",
        createdAt: "2026-12-03T10:07:00.000Z",
      });
      yield* insertProjectionTurnItem(sql, {
        id: "item:long-after",
        runId: "run:long-hook",
        at: "2026-12-03T10:07:00.000Z",
        message: { id: "run:long-hook:after", text: "The fixes are pushed." },
      });
      for (const [index, text] of ["Use tabs.", "Write tests first."].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-plain-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index + 1}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Scout: The audit found these issues:");
      assert.include(prompt, "and that is all. The fixes are pushed.");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });
  it.effect("finds a dream's completed runs through the completion-time index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN ${completedRunsInWindow(sql, botId, {
          since: "2026-12-03T02:30:00.000Z",
          until: "2026-12-04T02:30:00.000Z",
        })}
      `;
      // One plan row must seek the index on both ends of the window, not filter after it.
      assert.isTrue(
        plan.some(
          (row) =>
            row.detail.includes("orchestration_v2_projection_runs_last_executed_idx") &&
            row.detail.includes("completed_at>?") &&
            row.detail.includes("completed_at<?"),
        ),
        plan.map((row) => row.detail).join("\n"),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

it.effect.each([false, true])(
  "checks grounded Dream numeric polarity at settlement: supported proposal also present=%s",
  (mixed) => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const routines = yield* RoutineService.RoutineService;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      const evidence = "The capacity change is −20%.";
      for (const [index, text] of [
        evidence,
        "Keep the fixture notes concise.",
        "Save the sample in the shared folder.",
      ].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `sign-owner-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T10:0${index}:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      assert.lengthOf(world.launched, 1);
      const launch = world.launched[0]!;
      assert.deepEqual((yield* findDreamRun(sql, launch.commandId))?.ownerMessages[0], evidence);

      const falseClaim = "Capacity change is 20%.";
      const supportedClaim = "Capacity change is -20%.";
      const threadId = launch.threadId!;
      const run = world.finishRun(
        threadId,
        "completed",
        JSON.stringify({
          learned: (mixed ? [falseClaim, supportedClaim] : [falseClaim]).map((text) => ({
            text,
            from: [1],
            evidence: [evidence],
          })),
        }),
      );
      yield* routines.handleRunSettled({ threadId, runId: run.id, outcome: "completed" });
      const prefix = "- Cites [1] | Unverified proposal: ";
      const proposals = world.sent.flatMap(({ text }) =>
        text
          .split("\n")
          .flatMap((line) => (line.startsWith(prefix) ? [line.slice(prefix.length)] : [])),
      );
      assert.deepEqual(
        { wakes: world.sent.length, proposals },
        mixed ? { wakes: 1, proposals: [supportedClaim] } : { wakes: 0, proposals: [] },
      );
    }).pipe(Effect.provide(dreamTestLayer(world)));
  },
);
