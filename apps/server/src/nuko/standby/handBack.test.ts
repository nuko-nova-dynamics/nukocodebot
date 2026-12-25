import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { BotService } from "../../bots/BotService.ts";
import { ServerConfig } from "../../config.ts";
import {
  ServerEnvironment,
  ServerEnvironmentIdentity,
} from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { RoutineService } from "../routines/RoutineService.ts";
import { ensureChatTables, saveChatSupport } from "./chatStore.ts";
import { ensureCopyTables, type HomeCopyRow, type StandbyCopyRow } from "./copyStore.ts";
import {
  ensureHandBackTables,
  hasPendingHandBack,
  importHandBack,
  readHandBackBatch,
  readHandBackHistory,
  readHandBackPrompt,
  recordStandbyReceipt,
} from "./handBack.ts";
import { type CopyRequest, standbyError } from "./peerCopy.ts";
import type { StandbySnapshot } from "./snapshot.ts";
import { standbyApprovals } from "./standbyApproval.ts";
import { StandbyService, layer as standbyServiceLayer } from "./StandbyService.ts";
import {
  readChatBatch,
  rewriteStandbySummary,
  SUMMARY_RESPONSE_TIMEOUT,
  updateStandbySummary,
} from "./summary.ts";

const homeEnvironmentId = EnvironmentId.make("home");
const standbyPeerId = EnvironmentId.make("peer");
const standbyModel = { instanceId: ProviderInstanceId.make("fixture"), model: "fixture" };
type Dispatch = (
  target: EnvironmentId,
  request: CopyRequest,
) => ReturnType<StandbyService["Service"]["receive"]>;
const transport = vi.hoisted(() => ({ send: undefined as Dispatch | undefined }));
const sendCopy: Dispatch = (target, request) =>
  Effect.suspend(
    () => transport.send?.(target, request) ?? Effect.die("No fixture peer registered"),
  );

vi.mock("./peerCopy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./peerCopy.ts")>()),
  sendCopyRequest: (...args: Parameters<Dispatch>) => sendCopy(...args),
  openCopyConnection: (target: EnvironmentId) =>
    Effect.succeed((request: CopyRequest) => sendCopy(target, request)),
  probeHome: () => Effect.die("The fixture does not open standby chat"),
}));
vi.mock("./readiness.ts", () => ({ checkStandbyReadiness: () => Effect.void }));
vi.mock("./snapshot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./snapshot.ts")>()),
  buildStandbySnapshot: (id: ThreadId, previous: StandbySnapshot["summary"] | null) =>
    Effect.map(
      updateStandbySummary(id, standbyModel, true, previous),
      (summary): StandbySnapshot => ({
        homeEnvironmentId,
        botThreadId: id,
        name: "Fixture",
        botConfig: { enabled: true, muteChildren: false },
        archivedAt: null,
        chain: { chief: null, reportsTo: null, reports: [] },
        preferences: "",
        notes: [],
        watches: [],
        workers: [],
        routines: [],
        banks: {
          url: "https://memory.invalid/",
          own: "bot",
          shared: "all",
          archives: [],
          chiefOwnBanks: [],
        },
        modelSelection: standbyModel,
        providerDriver: ProviderDriverKind.make("claudeAgent"),
        summary,
      }),
    ),
}));
const links = Layer.mock(PeerLinks.PeerLinks)({
  names: Effect.succeed([{ environmentId: homeEnvironmentId, label: "Home fixture" }]),
});

it.layer(Layer.merge(Sqlite.layer({ filename: ":memory:" }), links))("standby hand-backs", (it) => {
  it.effect(
    "leads with the period and latest replies and pages the older conversation in order",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureHandBackTables(sql);
        const bot = ThreadId.make("paging-bot");
        const exchanges = Array.from({ length: 15 }, (_, i) => ({
          messageId: MessageId.make(`message-${i}`),
          receivedAt: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
          text: `User ${i} ` + "x".repeat(470),
          reply: `Reply ${i} ` + "y".repeat(570),
          status: "answered" as const,
          memoryUnavailable: false,
        }));
        yield* importHandBack(sql, bot, {
          handBackId: "bounded-return",
          standbyEnvironmentId: EnvironmentId.make("standby"),
          homeRevision: 1,
          summary: "",
          exchanges,
        });
        assert.isTrue(hasPendingHandBack(sql, bot));
        const prompt = () =>
          readHandBackPrompt(sql, bot, "Current turn", [], Effect.succeed(2_600));
        const first = (yield* prompt())!;
        assert.include(first.context, '"messageCount":15');
        assert.include(first.context, exchanges[0]!.receivedAt);
        assert.include(first.context, exchanges[14]!.reply);
        assert.notInclude(first.context, exchanges[13]!.text);
        assert.isBelow(first.context.indexOf("standby digest"), first.context.indexOf("User 0"));
        yield* recordStandbyReceipt(sql, {
          threadId: bot,
          status: "completed",
          nukoStandbyThrough: first.through,
        });
        const second = (yield* prompt())!;
        assert.notInclude(second.context, "standby digest");
        assert.notInclude(second.context, "Reply 14");
        assert.include(second.context, "Reply 0");
        assert.include(second.context, "User 1");
      }),
  );

  it.effect(
    "keeps ordered history on a lost acknowledgement, rejecting changes, and pages surrogate pairs safely",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({});
        yield* ensureHandBackTables(sql);
        const bot = ThreadId.make("home-bot");
        const reply = "🌅".repeat(1_500);
        const record = {
          handBackId: "return-1",
          standbyEnvironmentId: EnvironmentId.make("standby"),
          homeRevision: 1,
          summary: "The tide changed.",
          exchanges: [
            {
              messageId: MessageId.make("outage-1"),
              text: "?",
              receivedAt: "2026-01-01T00:00:00Z",
              reply,
              status: "answered" as const,
              memoryUnavailable: false,
            },
          ],
        };
        yield* importHandBack(sql, bot, record);
        yield* importHandBack(sql, bot, { ...record });
        assert.equal(
          (yield* Effect.flip(importHandBack(sql, bot, { ...record, homeRevision: 2 })))._tag,
          "StandbyError",
        );
        const later = {
          ...record,
          handBackId: "return-2",
          exchanges: [
            {
              ...record.exchanges[0]!,
              messageId: MessageId.make("outage-2"),
              text: "Later",
              reply: null,
              status: "interrupted" as const,
            },
          ],
        };
        yield* importHandBack(sql, bot, later);
        assert.deepEqual(yield* readHandBackHistory(sql, bot), [
          ...record.exchanges,
          ...later.exchanges,
        ]);
        let through = 0;
        let transcript = "";
        for (;;) {
          const page = yield* readHandBackBatch(sql, bot, through, 2_000);
          if (!page.entries.length) break;
          assert.isAbove(page.through, through);
          for (const entry of page.entries) {
            const data = JSON.parse(entry) as { speaker: string; text: string };
            if (data.speaker === "bot") {
              assert.isTrue(data.text.isWellFormed());
              transcript += data.text;
            }
          }
          through = page.through;
        }
        assert.equal(transcript, reply);
      }),
  );

  it.effect(
    "requires an exact home, bot, and enrollment before standby approval and supports revocation",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureCopyTables(sql);
        yield* ensureChatTables(sql);
        const approval = yield* standbyApprovals(sql);
        const botThreadId = ThreadId.make("bot-1");
        const enrollmentId = "enrollment-approved-by-owner";
        yield* sql`
          INSERT INTO nuko_standby_copy (enrollment_id, home, bot, session_id, revision, snapshot_json)
          VALUES (${enrollmentId}, ${homeEnvironmentId}, ${botThreadId}, 'session', 1, '{"name":"Fixture bot"}')
        `;
        yield* saveChatSupport(sql, enrollmentId, true);
        assert.equal(yield* approval.approvalOf(enrollmentId), "pending");

        const decision = { homeEnvironmentId, botThreadId, enrollmentId, approved: true };
        yield* approval
          .decide({ ...decision, botThreadId: ThreadId.make("other") })
          .pipe(Effect.flip);
        assert.equal((yield* approval.list()).enrollments[0]?.status, "pending");

        const approved = yield* approval.decide(decision);
        assert.equal(approved.status, "approved");
        assert.equal(yield* approval.approvalOf(enrollmentId), "approved");
        assert.equal((yield* approval.decide({ ...decision, approved: false })).status, "declined");
        assert.equal(yield* approval.approvalOf(enrollmentId), "declined");
      }),
  );

  it.effect(
    "summarizes imported hand-backs with tool-free models and reads only settled chat and public alerts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({});
        yield* ensureHandBackTables(sql);
        const thread = ThreadId.make("summary-bot");
        const time = "2026-01-01T00:00:00.000Z";
        const record = {
          handBackId: "outage",
          homeRevision: 3,
          standbyEnvironmentId: EnvironmentId.make("peer"),
          summary: "Ticket ACME-71 is waiting for a signature.",
          exchanges: [],
        };
        const prompts: string[] = [];
        const botModel = {
          instanceId: ProviderInstanceId.make("home-claude"),
          model: "fixture-model",
        };
        const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-codex" };
        const instance = {
          enabled: true,
          textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
            toolFree: true,
          }),
        } as ProviderInstance;
        const generator = Layer.mergeAll(
          ServerSettings.layerTest({
            textGenerationModelSelection: codexModel,
            providerInstances: {
              [codexModel.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
            },
          }),
          Layer.mock(ProviderInstanceRegistry)({
            getInstance: (id) => Effect.succeed(id === botModel.instanceId ? instance : undefined),
          }),
          Layer.mock(TextGeneration)({
            generateStandbySummary: ({ modelSelection, prompt, responseTimeout }) => {
              assert.deepEqual(modelSelection, botModel);
              assert.equal(responseTimeout, SUMMARY_RESPONSE_TIMEOUT);
              prompts.push(prompt);
              return Effect.succeed({ summary: "ACME-71 needs a signature." });
            },
          }),
        );
        yield* importHandBack(sql, thread, record);
        const first = yield* updateStandbySummary(thread, botModel, true, null).pipe(
          Effect.provide(generator),
        );
        assert.deepEqual(
          yield* updateStandbySummary(thread, botModel, true, first).pipe(
            Effect.provide(generator),
          ),
          first,
        );
        assert.include(prompts[0]!, record.summary);
        assert.lengthOf(prompts, 1);
        const refused = yield* updateStandbySummary(thread, codexModel, true, null).pipe(
          Effect.provide(generator),
          Effect.flip,
        );
        assert.include(refused.message, "run without tools");

        for (const ordinal of [1, 2, 3, 4]) {
          const id = "r" + ordinal;
          yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES(${id},${thread},${ordinal},'replay',${ordinal === 4 ? "running" : "completed"},${time},${ordinal === 4 ? null : time},'{}')`;
        }
        const messages = [
          ["a", 1, "user", { createdBy: "user", text: "界".repeat(13_000) }],
          ["b", 1, "assistant", { text: "Private progress" }],
          ["c", 1, "assistant", { text: "Final reply" }],
          ["d", 2, "user", { createdBy: "agent", text: "Private wake" }],
          ["e", 2, "assistant", { text: "Private output" }],
          ["f", 3, "user", { createdBy: "user", scheduledTaskId: "task", text: "Private routine" }],
          ["g", 3, "assistant", { text: "Private routine output" }],
          ["h", 4, "user", { createdBy: "user", text: "Unsettled chat" }],
        ] as const;
        for (const [id, r, role, payload] of messages) {
          yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
          VALUES(${id},${thread},${"r" + r},${role},0,${time},${time},${JSON.stringify(payload)})`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json,inline_work_output)
        VALUES('send',${thread},'r2',1,'dynamic_tool','completed',${time},${JSON.stringify({ toolName: "mcp__t3-code__send_to_user", output: { sentMessage: "Public alert" } })},1)`;
        const empty = { text: "", cursor: null, coveredAt: null };
        const page1 = yield* readChatBatch(thread, true, empty);
        assert.deepEqual(page1.entries, [{ speaker: "user", text: "界".repeat(12_000) }]);
        const page2 = yield* readChatBatch(thread, true, { ...empty, cursor: page1.cursor });
        assert.deepEqual(page2.entries, [
          { speaker: "user", text: "界".repeat(1_000) },
          { speaker: "bot", text: "Final reply" },
          { speaker: "bot", text: "Public alert" },
        ]);

        const previous = { text: "The ticket is open.", cursor: "1.0.0", coveredAt: time };
        const batch = {
          entries: [{ speaker: "user" as const, text: "Any update?" }],
          cursor: "2.0.0",
          coveredAt: time,
        };
        for (const [generate, message] of [
          [
            () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateStandbySummary",
                  detail:
                    "Claude CLI command failed: Not logged in · Please run /login (fixture-token)",
                }),
              ),
            "Sign in to the selected text generation provider on this machine.",
          ],
          [
            () => Effect.succeed({ summary: "界".repeat(2_667) }),
            "The model returned a summary that was too long.",
          ],
          [() => Effect.succeed({ summary: " " }), "The model returned an empty summary."],
        ] as const) {
          assert.deepEqual(yield* rewriteStandbySummary(previous, batch, generate), previous);
          assert.equal(
            (yield* Effect.flip(rewriteStandbySummary(null, batch, generate))).message,
            message,
          );
        }
        assert.equal(
          (yield* rewriteStandbySummary(previous, batch, () =>
            Effect.succeed({ summary: "Still open." }),
          )).cursor,
          batch.cursor,
        );
      }),
  );
});

const unusedStandbyServices = Layer.mergeAll(
  Layer.mock(BotService)({}),
  FileSystem.layerNoop({}),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("No fixture network")),
  ),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/fixture-only" }),
  Path.layer,
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(RoutineService)({}),
  Layer.succeed(
    ServerConfig,
    new Proxy({} as ServerConfig["Service"], {
      get: () => {
        throw new Error("No fixture server configuration");
      },
    }),
  ),
  Layer.mock(ServerEnvironmentIdentity)({}),
  Layer.mock(ThreadLaunchService)({}),
);

const buildStandbyService = (
  id: EnvironmentId,
  generateStandbySummary: NonNullable<TextGeneration["Service"]["generateStandbySummary"]>,
) => {
  const instance = {
    enabled: true,
    textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
      toolFree: true,
    }),
  } as ProviderInstance;
  return Layer.build(
    Layer.provideMerge(
      standbyServiceLayer,
      Layer.mergeAll(
        unusedStandbyServices,
        Layer.fresh(Sqlite.layer({ filename: ":memory:" })),
        SecureRandom.layerWebCrypto,
        ServerSettings.layerTest(),
        Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(id) }),
        Layer.mock(PeerLinks.PeerLinks)({ names: Effect.succeed([]) }),
        Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.succeed(instance) }),
        Layer.mock(TextGeneration)({ generateStandbySummary }),
      ),
    ),
  );
};

const insertChatTurn = (sql: SqlClient.SqlClient, bot: ThreadId, ordinal: number) => {
  const line = `turn-${ordinal}`;
  const at = DateTime.formatIso(
    DateTime.makeUnsafe(Date.parse("2025-12-31T23:59:59.000Z") + ordinal),
  );
  return sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
    VALUES(${line},${bot},${ordinal},'replay','completed',${at},${at},'{}')`.pipe(
    Effect.andThen(
      sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES(${line},${bot},${line},'user',0,${at},${at},${JSON.stringify({ createdBy: "user", text: line })})`,
    ),
  );
};

const insertTurn = (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  ordinal: number,
  runId: string,
  text: string,
) => {
  const at = DateTime.formatIso(
    DateTime.makeUnsafe(Date.parse("2025-12-31T23:59:59.000Z") + ordinal),
  );
  return sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
    VALUES(${runId},${bot},${ordinal},'replay','completed',${at},${at},'{}')`.pipe(
    Effect.andThen(
      sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES(${runId},${bot},${runId},'user',0,${at},${at},${JSON.stringify({ createdBy: "user", text })})`,
    ),
  );
};

/** Enrolls a Bot, then starts a refresh whose summary rewrite waits until it is released. */
const startSlowRefresh = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
  const bot = ThreadId.make("standby-slow-summary-bot");
  const rewriteStarted = yield* Deferred.make<void>();
  const finishRewrite = yield* Deferred.make<void>();
  let calls = 0;
  const generate: NonNullable<TextGeneration["Service"]["generateStandbySummary"]> = () => {
    calls += 1;
    const summary = Effect.succeed({ summary: `summary-${calls}` });
    // Enrollment's own rewrite answers at once; the refresh's rewrite waits to be released.
    return calls === 1
      ? summary
      : Deferred.succeed(rewriteStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishRewrite)),
          Effect.andThen(summary),
        );
  };
  const homeContext = yield* buildStandbyService(homeEnvironmentId, generate);
  const peerContext = yield* buildStandbyService(standbyPeerId, generate);
  const owner = Context.get(homeContext, StandbyService);
  const receiver = Context.get(peerContext, StandbyService);
  const homeSql = Context.get(homeContext, SqlClient.SqlClient);
  const sent: string[] = [];
  transport.send = (target, input) => {
    const request = { ...input, chatProtocol: 1 } as const;
    if (target === homeEnvironmentId) return owner.receive(request, "peer-session", "");
    if (target !== standbyPeerId) return Effect.die("Unexpected fixture peer");
    sent.push("revision" in request ? `${request.op}:${request.revision}` : request.op);
    return receiver.receive(request, "home-session", "");
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      transport.send = undefined;
    }),
  );
  yield* runMigrations({}).pipe(Effect.provideContext(homeContext));
  yield* insertChatTurn(homeSql, bot, 1);
  yield* TestClock.adjust(0);
  yield* owner.set({
    botThreadId: bot,
    standbyEnvironmentId: standbyPeerId,
    serviceInstalled: true,
  });
  assert.include(sent, "apply:1");

  yield* insertChatTurn(homeSql, bot, 2);
  yield* TestClock.adjust("1 minute");
  yield* Deferred.await(rewriteStarted).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
  sent.length = 0;
  const release = Deferred.succeed(finishRewrite, undefined).pipe(
    Effect.andThen(Effect.sleep("200 millis").pipe(TestClock.withLive)),
  );
  return { bot, homeContext, homeSql, owner, release, sent };
});

it.effect("lets a standby be removed while a refresh's summary rewrite is still running", () =>
  Effect.gen(function* () {
    const { bot, homeSql, owner, release, sent } = yield* startSlowRefresh;

    const removed = yield* owner
      .set({ botThreadId: bot, standbyEnvironmentId: null, serviceInstalled: true })
      .pipe(Effect.timeoutOption("2 seconds"), TestClock.withLive);
    assert.isTrue(Option.isSome(removed));

    yield* release;
    assert.notInclude(sent, "apply:2");
    assert.lengthOf(yield* homeSql`SELECT * FROM nuko_standby_home WHERE bot = ${bot}`, 0);
  }),
);

it.effect(
  "catches up settled chat on idle ticks and marks only applied copies as acknowledged",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
      const bot = ThreadId.make("standby-service-bot");
      const generated: string[][] = [];
      const generate: NonNullable<TextGeneration["Service"]["generateStandbySummary"]> = ({
        prompt,
      }) =>
        Effect.sync(() => {
          const { previousSummary, newMessages } = JSON.parse(prompt.split("\n\n").at(-1)!) as {
            previousSummary: string;
            newMessages: ReadonlyArray<{ text: string }>;
          };
          const batch = newMessages.map(({ text }) => text);
          generated.push(batch);
          return { summary: [previousSummary, ...batch].filter(Boolean).join(",") };
        });
      const homeContext = yield* buildStandbyService(homeEnvironmentId, generate);
      const peerContext = yield* buildStandbyService(standbyPeerId, generate);
      const owner = Context.get(homeContext, StandbyService);
      const receiver = Context.get(peerContext, StandbyService);
      const homeSql = Context.get(homeContext, SqlClient.SqlClient);
      const peerSql = Context.get(peerContext, SqlClient.SqlClient);
      const attempted: number[] = [];
      const applied: number[] = [];
      transport.send = (target, input) => {
        const request = { ...input, chatProtocol: 1 } as const;
        if (target === homeEnvironmentId) return owner.receive(request, "peer-session", "");
        if (target !== standbyPeerId) return Effect.die("Unexpected fixture peer");
        const receive = receiver.receive(request, "home-session", "");
        if (request.op === "apply") {
          attempted.push(request.revision);
          if (request.revision === 2) return Effect.fail(standbyError("Fixture peer unavailable."));
          return receive.pipe(Effect.tap(() => Effect.sync(() => applied.push(request.revision))));
        }
        return receive;
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          transport.send = undefined;
        }),
      );
      yield* runMigrations({}).pipe(Effect.provideContext(homeContext));
      const chats = Array.from({ length: 34 }, (_, ordinal) => `turn-${ordinal + 1}`);
      for (const [offset, line] of chats.entries()) {
        const at = DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2025-12-31T23:59:59.000Z") + offset),
        );
        yield* homeSql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES(${line},${bot},${offset + 1},'replay','completed',${at},${at},'{}')`;
        yield* homeSql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES(${line},${bot},${line},'user',0,${at},${at},${JSON.stringify({ createdBy: "user", text: line })})`;
      }
      const readHome = homeSql<HomeCopyRow>`SELECT * FROM nuko_standby_home WHERE bot = ${bot}`;
      const readPeer = peerSql<StandbyCopyRow>`SELECT * FROM nuko_standby_copy WHERE bot = ${bot}`;
      const readStatus = owner.get({ botThreadId: bot });
      yield* TestClock.adjust(0);
      yield* owner.set({
        botThreadId: bot,
        standbyEnvironmentId: standbyPeerId,
        serviceInstalled: true,
      });
      const [first] = yield* readHome;
      assert.equal(first?.acknowledged_revision, 1);
      assert.equal((yield* readPeer)[0]?.revision, 1);
      yield* TestClock.adjust("59 seconds");
      assert.deepEqual(attempted, [1]);
      yield* TestClock.adjust("1 second");
      const [notApplied] = yield* readHome;
      assert.equal(notApplied?.revision, 2);
      assert.equal(notApplied?.acknowledged_revision, 1);
      assert.equal((yield* readStatus).lastCopiedAt, first?.last_copied_at);
      assert.equal((yield* readStatus).copyReady, false);
      assert.equal((yield* readPeer)[0]?.revision, 1);
      yield* TestClock.adjust("1 minute");
      const [settled] = yield* readHome;
      const [received] = yield* readPeer;
      assert.deepEqual(generated, [chats.slice(0, 16), chats.slice(16, 32), chats.slice(32)]);
      assert.deepEqual(attempted, [1, 2, 3]);
      assert.deepEqual(applied, [1, 3]);
      assert.equal(settled?.acknowledged_revision, 3);
      assert.equal(settled?.last_copied_at, "2026-01-01T00:02:00.000Z");
      assert.equal(received?.revision, 3);
      assert.equal(received?.snapshot_json, settled?.snapshot_json);
      assert.equal(
        (JSON.parse(received!.snapshot_json!) as StandbySnapshot).summary.text,
        chats.join(","),
      );
      assert.equal((yield* readStatus).copyReady, true);
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(attempted, [1, 2, 3]);
      assert.lengthOf(generated, 3);
      assert.equal((yield* readStatus).lastCopiedAt, settled?.last_copied_at);
    }),
);

it.effect("lowers summary rewrites to an advertised cheap effort from the live model list", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({});
    yield* ensureHandBackTables(sql);
    const bot = ThreadId.make("summary-effort-bot");
    const botModel = {
      instanceId: ProviderInstanceId.make("home-claude"),
      model: "fixture-model",
      options: [{ id: "effort", value: "max" }],
    };
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-codex" };
    const liveInstance = {
      enabled: true,
      snapshot: {
        getSnapshot: Effect.succeed({
          models: [
            {
              slug: botModel.model,
              name: botModel.model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                      { id: "max", label: "Max" },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      },
      textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
        toolFree: true,
      }),
    } as unknown as ProviderInstance;
    const captured: Array<{
      readonly instanceId: string;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
    }> = [];
    const generator = Layer.mergeAll(
      ServerSettings.layerTest({
        textGenerationModelSelection: codexModel,
        providerInstances: {
          [codexModel.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
        },
      }),
      Layer.mock(ProviderInstanceRegistry)({
        getInstance: (id) => Effect.succeed(id === botModel.instanceId ? liveInstance : undefined),
      }),
      Layer.mock(TextGeneration)({
        generateStandbySummary: ({ modelSelection }) => {
          captured.push(modelSelection);
          return Effect.succeed({ summary: "Updated summary." });
        },
      }),
    );
    yield* insertTurn(sql, bot, 1, "effort-run-1", "First message");
    const first = yield* updateStandbySummary(bot, botModel, true, null).pipe(
      Effect.provide(generator),
    );
    assert.deepEqual(captured[0], { ...botModel, options: [{ id: "effort", value: "low" }] });
    yield* insertTurn(sql, bot, 2, "effort-run-2", "Second message");
    const unlisted = { ...botModel, model: "not-in-live-catalog" };
    yield* updateStandbySummary(bot, unlisted, true, first).pipe(Effect.provide(generator));
    assert.deepEqual(captured[1], unlisted);
  }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" }))),
);

it.effect("backs off failed summary rewrites per Bot, growing until a success resets it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({});
    yield* ensureHandBackTables(sql);
    const bot = ThreadId.make("summary-backoff-bot");
    const botModel = {
      instanceId: ProviderInstanceId.make("home-claude"),
      model: "fixture-model",
    };
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-codex" };
    const instance = {
      enabled: true,
      textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
        toolFree: true,
      }),
    } as ProviderInstance;
    let shouldFail = true;
    let calls = 0;
    const generator = Layer.mergeAll(
      ServerSettings.layerTest({
        textGenerationModelSelection: codexModel,
        providerInstances: {
          [codexModel.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
        },
      }),
      Layer.mock(ProviderInstanceRegistry)({
        getInstance: (id) => Effect.succeed(id === botModel.instanceId ? instance : undefined),
      }),
      Layer.mock(TextGeneration)({
        generateStandbySummary: () => {
          calls += 1;
          return shouldFail
            ? Effect.fail(
                new TextGenerationError({
                  operation: "generateStandbySummary",
                  detail: "Model timed out.",
                }),
              )
            : Effect.succeed({ summary: "Backoff summary." });
        },
      }),
    );
    const update = (previous: StandbySnapshot["summary"] | null = null) =>
      updateStandbySummary(bot, botModel, true, previous).pipe(Effect.provide(generator));
    yield* insertTurn(sql, bot, 1, "backoff-run-1", "First message");
    yield* Effect.flip(update());
    assert.equal(calls, 1);
    yield* TestClock.adjust("1 minute");
    yield* Effect.flip(update());
    assert.equal(calls, 1);
    yield* TestClock.adjust("1 minute");
    yield* Effect.flip(update());
    assert.equal(calls, 2);
    for (let minute = 0; minute < 3; minute++) {
      yield* TestClock.adjust("1 minute");
      yield* Effect.flip(update());
      assert.equal(calls, 2);
    }
    yield* TestClock.adjust("1 minute");
    shouldFail = false;
    const first = yield* update();
    assert.equal(calls, 3);
    assert.equal(first.text, "Backoff summary.");
    yield* insertTurn(sql, bot, 2, "backoff-run-2", "Second message");
    shouldFail = true;
    assert.deepEqual(yield* update(first), first);
    assert.equal(calls, 4);
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(yield* update(first), first);
    assert.equal(calls, 4);
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(yield* update(first), first);
    assert.equal(calls, 5);
  }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" }))),
);

it.effect(
  "keeps an existing summary and lets the snapshot refresh when no tool-free model is available",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({});
      yield* ensureHandBackTables(sql);
      const bot = ThreadId.make("summary-no-tool-free-model-bot");
      const botModel = {
        instanceId: ProviderInstanceId.make("home-claude"),
        model: "fixture-model",
      };
      const disabledModel = {
        instanceId: ProviderInstanceId.make("disabled-provider"),
        model: "fixture-disabled",
      };
      const codexInstance = ProviderInstanceId.make("codex");
      const claudeInstance = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      const disabled = {
        enabled: false,
        textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
          toolFree: false,
        }),
      } as ProviderInstance;
      const generator = Layer.mergeAll(
        ServerSettings.layerTest({
          textGenerationModelSelection: disabledModel,
          providerInstances: {
            [codexInstance]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
            [claudeInstance]: { driver, enabled: false, config: {} },
            [disabledModel.instanceId]: { driver, enabled: false, config: {} },
          },
        }),
        Layer.mock(ProviderInstanceRegistry)({
          getInstance: (id) =>
            Effect.succeed(
              id === botModel.instanceId || id === disabledModel.instanceId ? disabled : undefined,
            ),
        }),
        Layer.mock(TextGeneration)({
          generateStandbySummary: () => Effect.die("No tool-free model may generate a summary."),
        }),
      );
      const previous = { text: "Cached summary.", cursor: null, coveredAt: null };
      yield* insertTurn(sql, bot, 1, "no-model-run-1", "New message");
      assert.deepEqual(
        yield* updateStandbySummary(bot, botModel, true, previous).pipe(Effect.provide(generator)),
        previous,
      );
    }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" }))),
);

it.effect("clears summary backoff when the Bot's model selection changes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({});
    yield* ensureHandBackTables(sql);
    const bot = ThreadId.make("summary-model-change-bot");
    const firstModel = {
      instanceId: ProviderInstanceId.make("home-claude"),
      model: "fixture-model",
    };
    const nextModel = { ...firstModel, model: "fixture-next-model" };
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-codex" };
    const instance = {
      enabled: true,
      textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
        toolFree: true,
      }),
    } as ProviderInstance;
    let shouldFail = true;
    let calls = 0;
    const generator = Layer.mergeAll(
      ServerSettings.layerTest({
        textGenerationModelSelection: codexModel,
        providerInstances: {
          [codexModel.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
        },
      }),
      Layer.mock(ProviderInstanceRegistry)({
        getInstance: (id) => Effect.succeed(id === firstModel.instanceId ? instance : undefined),
      }),
      Layer.mock(TextGeneration)({
        generateStandbySummary: () => {
          calls += 1;
          return shouldFail
            ? Effect.fail(
                new TextGenerationError({
                  operation: "generateStandbySummary",
                  detail: "Model timed out.",
                }),
              )
            : Effect.succeed({ summary: "Changed-model summary." });
        },
      }),
    );
    yield* insertTurn(sql, bot, 1, "model-change-run-1", "First message");
    const firstFailure = yield* updateStandbySummary(bot, firstModel, true, null).pipe(
      Effect.provide(generator),
      Effect.flip,
    );
    assert.include(firstFailure.message, "took too long");
    assert.equal(calls, 1);
    shouldFail = false;
    const next = yield* updateStandbySummary(bot, nextModel, true, null).pipe(
      Effect.provide(generator),
    );
    assert.equal(calls, 2);
    assert.equal(next.text, "Changed-model summary.");
  }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" }))),
);

it.effect("clears summary backoff when the text generation model setting changes", () => {
  const bot = ThreadId.make("summary-setting-change-bot");
  const botModel = {
    instanceId: ProviderInstanceId.make("home-claude"),
    model: "fixture-model",
  };
  const modelA = { instanceId: ProviderInstanceId.make("text-a"), model: "fixture-a" };
  const modelB = { instanceId: ProviderInstanceId.make("text-b"), model: "fixture-b" };
  const instance = {
    enabled: true,
    textGeneration: fromRunner("Fixture", () => Effect.die("capability only"), {
      toolFree: true,
    }),
  } as ProviderInstance;
  let shouldFail = true;
  let calls = 0;
  const seen: string[] = [];
  const generator = Layer.mergeAll(
    ServerSettings.layerTest({
      textGenerationModelSelection: modelA,
      providerInstances: {
        [modelA.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
        [modelB.instanceId]: { driver: ProviderDriverKind.make("codex"), config: {} },
      },
    }),
    Layer.mock(ProviderInstanceRegistry)({
      getInstance: (id) =>
        Effect.succeed(id === modelA.instanceId || id === modelB.instanceId ? instance : undefined),
    }),
    Layer.mock(TextGeneration)({
      generateStandbySummary: ({ modelSelection }) => {
        calls += 1;
        seen.push(modelSelection.model);
        return shouldFail
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateStandbySummary",
                detail: "Model timed out.",
              }),
            )
          : Effect.succeed({ summary: "Changed-setting summary." });
      },
    }),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({});
    yield* ensureHandBackTables(sql);
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* insertTurn(sql, bot, 1, "setting-change-run-1", "First message");
    const failure = yield* updateStandbySummary(bot, botModel, true, null).pipe(Effect.flip);
    assert.include(failure.message, "took too long");
    assert.equal(calls, 1);
    assert.deepEqual(seen, [modelA.model]);
    yield* settings.updateSettings({ textGenerationModelSelection: modelB });
    shouldFail = false;
    const next = yield* updateStandbySummary(bot, botModel, true, null);
    assert.equal(calls, 2);
    assert.deepEqual(seen, [modelA.model, modelB.model]);
    assert.equal(next.text, "Changed-setting summary.");
  }).pipe(Effect.provide(Layer.mergeAll(generator, Sqlite.layer({ filename: ":memory:" }))));
});

it.effect("retries a failed enrollment's summary immediately without waiting for backoff", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
    const bot = ThreadId.make("standby-enrollment-retry-bot");
    let shouldFail = true;
    let calls = 0;
    const generate: NonNullable<TextGeneration["Service"]["generateStandbySummary"]> = () => {
      calls += 1;
      return shouldFail
        ? Effect.fail(
            new TextGenerationError({
              operation: "generateStandbySummary",
              detail: "Model timed out.",
            }),
          )
        : Effect.succeed({ summary: "Enrollment summary." });
    };
    const homeContext = yield* buildStandbyService(homeEnvironmentId, generate);
    const peerContext = yield* buildStandbyService(standbyPeerId, generate);
    const owner = Context.get(homeContext, StandbyService);
    const receiver = Context.get(peerContext, StandbyService);
    const homeSql = Context.get(homeContext, SqlClient.SqlClient);
    transport.send = (target, input) => {
      const request = { ...input, chatProtocol: 1 } as const;
      if (target === homeEnvironmentId) return owner.receive(request, "peer-session", "");
      if (target !== standbyPeerId) return Effect.die("Unexpected fixture peer");
      return receiver.receive(request, "home-session", "");
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        transport.send = undefined;
      }),
    );
    yield* runMigrations({}).pipe(Effect.provideContext(homeContext));
    yield* insertChatTurn(homeSql, bot, 1);
    yield* TestClock.adjust(0);
    const failed = yield* owner
      .set({
        botThreadId: bot,
        standbyEnvironmentId: standbyPeerId,
        serviceInstalled: true,
      })
      .pipe(Effect.flip);
    assert.include(failed.message, "took too long");
    assert.equal(calls, 1);
    assert.lengthOf(yield* homeSql`SELECT * FROM nuko_standby_home WHERE bot = ${bot}`, 0);
    shouldFail = false;
    const enrolled = yield* owner.set({
      botThreadId: bot,
      standbyEnvironmentId: standbyPeerId,
      serviceInstalled: true,
    });
    assert.equal(calls, 2);
    assert.equal(enrolled.copyReady, true);
    assert.lengthOf(yield* homeSql`SELECT * FROM nuko_standby_home WHERE bot = ${bot}`, 1);
  }),
);

it.effect("refreshes another Bot and retries a retirement while one Bot's rewrite is blocked", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));
    const slowBot = ThreadId.make("standby-independent-slow-bot");
    const fastBot = ThreadId.make("standby-independent-fast-bot");
    const rewriteStarted = yield* Deferred.make<void>();
    const finishRewrite = yield* Deferred.make<void>();
    const fastApplied = yield* Deferred.make<number>();
    const fastAppliedAgain = yield* Deferred.make<number>();
    const retired = yield* Deferred.make<void>();
    let blockSlow = false;
    const generate: NonNullable<TextGeneration["Service"]["generateStandbySummary"]> = ({
      prompt,
    }) =>
      blockSlow && prompt.includes("slow-chat-turn")
        ? Deferred.succeed(rewriteStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishRewrite)),
            Effect.as({ summary: "Slow summary." }),
          )
        : Effect.succeed({ summary: "Fast summary." });
    const homeContext = yield* buildStandbyService(homeEnvironmentId, generate);
    const peerContext = yield* buildStandbyService(standbyPeerId, generate);
    const owner = Context.get(homeContext, StandbyService);
    const receiver = Context.get(peerContext, StandbyService);
    const homeSql = Context.get(homeContext, SqlClient.SqlClient);
    transport.send = (target, input) => {
      const request = { ...input, chatProtocol: 1 } as const;
      if (target === homeEnvironmentId) return owner.receive(request, "peer-session", "");
      if (target !== standbyPeerId) return Effect.die("Unexpected fixture peer");
      return receiver.receive(request, "home-session", "").pipe(
        Effect.tap(() => {
          if (request.op === "apply" && request.bot === fastBot && request.revision === 3)
            return Deferred.succeed(fastAppliedAgain, request.revision).pipe(Effect.asVoid);
          if (request.op === "apply" && request.bot === fastBot)
            return Deferred.succeed(fastApplied, request.revision).pipe(Effect.asVoid);
          if (request.op === "retire") return Deferred.succeed(retired, undefined);
          return Effect.void;
        }),
      );
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        transport.send = undefined;
      }),
    );
    yield* runMigrations({}).pipe(Effect.provideContext(homeContext));
    yield* insertTurn(homeSql, slowBot, 1, "slow-run-1", "slow initial turn");
    yield* insertTurn(homeSql, fastBot, 2, "fast-run-1", "fast initial turn");
    yield* TestClock.adjust(0);
    yield* owner.set({
      botThreadId: slowBot,
      standbyEnvironmentId: standbyPeerId,
      serviceInstalled: true,
    });
    yield* owner.set({
      botThreadId: fastBot,
      standbyEnvironmentId: standbyPeerId,
      serviceInstalled: true,
    });
    yield* insertTurn(homeSql, slowBot, 3, "slow-run-2", "slow-chat-turn");
    yield* insertTurn(homeSql, fastBot, 4, "fast-run-2", "fast-chat-turn");
    yield* homeSql`
        INSERT INTO nuko_standby_retire (enrollment_id, home, standby, bot)
        VALUES ('fixture-retire', ${homeEnvironmentId}, ${standbyPeerId}, ${ThreadId.make("retired-bot")})
      `;
    blockSlow = true;
    yield* TestClock.adjust("1 minute");
    yield* Deferred.await(rewriteStarted).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
    yield* Deferred.await(fastApplied).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
    yield* Deferred.await(retired).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
    yield* insertTurn(homeSql, fastBot, 5, "fast-run-3", "fast-chat-turn-again");
    yield* TestClock.adjust("1 minute");
    yield* Deferred.await(fastAppliedAgain).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
    yield* Deferred.succeed(finishRewrite, undefined).pipe(
      Effect.andThen(Effect.sleep("100 millis").pipe(TestClock.withLive)),
    );
  }),
);
