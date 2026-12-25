import { assert, it } from "@effect/vitest";
import { EnvironmentId, GuestMessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DelegatedFrom,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "./controlRules.ts";
import { HISTORY_SEARCH_MAX_CHARS, searchBotHistory } from "./HistorySearchService.ts";

import {
  legacyExclusions,
  legacyMessageId,
  legacyRecoveries,
  legacyTypedText,
  seedLegacyAnswer,
} from "./legacyAnswerTestkit.ts";

const botA = ThreadId.make("bot-hist-a");
const botB = ThreadId.make("bot-hist-b");
const workerA = ThreadId.make("worker-hist-a");

const seedMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly messageId: string;
    readonly threadId: ThreadId;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: string;
    readonly runId?: string;
    readonly createdBy?: "user" | "agent";
    readonly omitCreatedBy?: boolean;
    readonly creationSource?: string;
    readonly omitCreationSource?: boolean;
    readonly scheduledTaskId?: string | null;
    readonly context?: OrchestrationV2ConversationMessage["context"];
    readonly senderThreadId?: ThreadId;
    readonly linkedSender?: OrchestrationV2ConversationMessage["linkedSender"];
    readonly notification?: Record<string, unknown> | null;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${input.messageId},
      ${input.threadId},
      ${input.runId ?? null},
      ${input.role},
      0,
      ${input.createdAt},
      ${input.createdAt},
      ${JSON.stringify({
        id: input.messageId,
        role: input.role,
        text: input.text,
        runId: input.runId ?? null,
        streaming: false,
        ...(input.omitCreatedBy
          ? {}
          : { createdBy: input.createdBy ?? (input.role === "user" ? "user" : "agent") }),
        ...(input.omitCreationSource
          ? {}
          : {
              creationSource: input.creationSource ?? (input.role === "user" ? "web" : "provider"),
            }),
        scheduledTaskId: input.scheduledTaskId,
        context: input.context,
        senderThreadId: input.senderThreadId,
        linkedSender: input.linkedSender,
        notification: input.notification ?? null,
      })}
    )
  `;

const seedThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly parentThreadId?: ThreadId;
    readonly isBot?: boolean;
    readonly archivedAt?: string;
    readonly deletedAt?: string;
    readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
    readonly groupedUnderThreadId?: ThreadId;
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${input.threadId},
      'proj-1',
      'Thread',
      'claudeAgent',
      'full-access',
      'default',
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      ${input.archivedAt ?? null},
      ${input.deletedAt ?? null},
      ${JSON.stringify({
        id: input.threadId,
        lineage:
          input.parentThreadId === undefined
            ? null
            : { parentThreadId: input.parentThreadId, relationshipToParent: "worker" },
        botConfig: input.isBot ? { avatar: "fox" } : null,
        ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
        ...(input.groupedUnderThreadId === undefined
          ? {}
          : { groupedUnderThreadId: input.groupedUnderThreadId }),
      })}
    )
  `;

/** Message IDs the message-search FTS index holds. */
const indexedMessageIds = (sql: SqlClient.SqlClient) =>
  sql<{ readonly messageId: string }>`
    SELECT messages.message_id AS "messageId"
    FROM orchestration_v2_message_search AS search
    INNER JOIN orchestration_v2_projection_messages AS messages ON messages.rowid = search.rowid
  `.pipe(Effect.map((rows) => new Set(rows.map((row) => row.messageId))));

// Each test migrates to 129, seeds, then runs migration 130 (CleanMessageSearchIndex) and the rest,
// so the cleaned index and its triggers are what search reads.
const freshDatabase = NodeSqliteClient.layer({ filename: ":memory:" });
const archivedWorker = ThreadId.make("worker-hist-archived");
const delegateWorker = ThreadId.make("worker-hist-delegate");

it.effect.each([
  { kind: "archived", workerId: archivedWorker },
  { kind: "remote-delegate", workerId: delegateWorker },
] as const)("own_threads finds a message the index leaves out in a $kind worker", ({ workerId }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 129 });
    yield* seedThread(sql, { threadId: botA, isBot: true });
    yield* seedThread(sql, {
      threadId: workerId,
      parentThreadId: botA,
      ...(workerId === archivedWorker
        ? { archivedAt: "2026-12-02T00:00:00.000Z" }
        : {
            delegatedFrom: {
              environmentId: EnvironmentId.make("fixture-peer"),
              threadId: ThreadId.make("peer-thread"),
              title: "Peer",
            },
          }),
    });
    yield* seedThread(sql, { threadId: botB, isBot: true });
    yield* seedThread(sql, {
      threadId: ThreadId.make("worker-hist-b"),
      parentThreadId: botB,
      archivedAt: "2026-12-02T00:00:00.000Z",
    });
    yield* seedMessage(sql, {
      messageId: "m-hidden-worker",
      threadId: workerId,
      role: "assistant",
      text: "Worker confirmed the Kestrel rollout finished.",
      createdAt: "2026-12-02T10:00:00.000Z",
    });
    yield* seedMessage(sql, {
      messageId: "m-other-bot-worker",
      threadId: ThreadId.make("worker-hist-b"),
      role: "assistant",
      text: "Bot B worker: Kestrel rollout notes.",
      createdAt: "2026-12-02T11:00:00.000Z",
    });
    yield* runMigrations();

    assert.isFalse((yield* indexedMessageIds(sql)).has("m-hidden-worker"));
    const own = yield* searchBotHistory(sql, {
      botThreadId: botA,
      query: "Kestrel rollout",
      scope: "own_threads",
    });
    assert.deepStrictEqual(
      own.hits.map((hit) => [hit.messageId, hit.threadId, hit.automated]),
      [["m-hidden-worker", workerId, true]],
    );
    assert.isFalse(own.truncated);
    assert.lengthOf(
      (yield* searchBotHistory(sql, { botThreadId: botA, query: "Kestrel rollout" })).hits,
      0,
    );
  }).pipe(Effect.provide(freshDatabase)),
);

it.effect("lists a Bot's workers through the parent index, not by reading every thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    // The same shape HistorySearchService uses to list a Bot's workers: one lookup per owner field.
    const plan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN
      SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
      WHERE json_valid(child.payload_json)
        AND json_extract(child.payload_json, '$.lineage.parentThreadId') = ${botA}
      UNION
      SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
      WHERE json_valid(child.payload_json)
        AND json_extract(child.payload_json, '$.groupedUnderThreadId') = ${botA}
    `;
    const details = plan.map(({ detail }) => detail).join(" | ");
    assert.include(details, "nuko_projection_threads_parent_idx");
    assert.include(details, "nuko_projection_threads_group_idx");
    assert.notInclude(details, "SCAN child", details);
  }).pipe(Effect.provide(freshDatabase)),
);

it.effect("both scopes find a message the index leaves out in an archived Bot thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 129 });
    yield* seedThread(sql, { threadId: botA, isBot: true, archivedAt: "2026-12-02T00:00:00.000Z" });
    yield* seedMessage(sql, {
      messageId: "m-archived-bot",
      threadId: botA,
      role: "user",
      text: "Riley asked about the Plover migration window.",
      createdAt: "2026-12-02T10:00:00.000Z",
    });
    yield* runMigrations();

    assert.isFalse((yield* indexedMessageIds(sql)).has("m-archived-bot"));
    for (const scope of ["this_bot", "own_threads"] as const) {
      const result = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "Plover migration",
        scope,
      });
      assert.deepStrictEqual(
        result.hits.map((hit) => hit.messageId),
        ["m-archived-bot"],
        scope,
      );
    }
  }).pipe(Effect.provide(freshDatabase)),
);

it.effect.each([
  { kind: "live", archivedAt: undefined },
  { kind: "archived", archivedAt: "2026-12-02T00:00:00.000Z" },
] as const)(
  "own_threads finds a $kind worker grouped under the Bot without lineage",
  ({ archivedAt }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 129 });
      yield* seedThread(sql, { threadId: botA, isBot: true });
      // create_threads and Bot routines record the owner here and leave lineage empty.
      yield* seedThread(sql, {
        threadId: ThreadId.make("worker-hist-grouped"),
        groupedUnderThreadId: botA,
        ...(archivedAt === undefined ? {} : { archivedAt }),
      });
      yield* seedMessage(sql, {
        messageId: "m-grouped-worker",
        threadId: ThreadId.make("worker-hist-grouped"),
        role: "assistant",
        text: "Grouped worker finished the Osprey export.",
        createdAt: "2026-12-02T10:00:00.000Z",
      });
      yield* runMigrations();

      const own = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "Osprey export",
        scope: "own_threads",
      });
      assert.deepStrictEqual(
        own.hits.map((hit) => hit.messageId),
        ["m-grouped-worker"],
      );
    }).pipe(Effect.provide(freshDatabase)),
);

it.effect("a deleted worker stays out of search even while its messages remain", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 129 });
    yield* seedThread(sql, { threadId: botA, isBot: true });
    // A live fork can keep a deleted worker's rows; Delete must still remove it from search.
    yield* seedThread(sql, {
      threadId: ThreadId.make("worker-hist-deleted"),
      parentThreadId: botA,
      deletedAt: "2026-12-02T00:00:00.000Z",
    });
    yield* seedMessage(sql, {
      messageId: "m-deleted-worker",
      threadId: ThreadId.make("worker-hist-deleted"),
      role: "assistant",
      text: "Deleted worker noted the Heron cutover.",
      createdAt: "2026-12-02T10:00:00.000Z",
    });
    yield* runMigrations();

    for (const scope of ["this_bot", "own_threads"] as const) {
      const result = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "Heron cutover",
        scope,
      });
      assert.lengthOf(result.hits, 0, scope);
    }
  }).pipe(Effect.provide(freshDatabase)),
);

it.effect("keeps ranking, limit and filters when indexed and scanned hits mix", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 129 });
    const liveWorker = ThreadId.make("worker-hist-live");
    yield* seedThread(sql, { threadId: botA, isBot: true });
    yield* seedThread(sql, { threadId: liveWorker, parentThreadId: botA });
    yield* seedThread(sql, {
      threadId: archivedWorker,
      parentThreadId: botA,
      archivedAt: "2026-12-02T00:00:00.000Z",
    });
    const message = (messageId: string, threadId: ThreadId, minute: number) =>
      seedMessage(sql, {
        messageId,
        threadId,
        role: "assistant",
        text: `Kestrel rollout step ${messageId}.`,
        createdAt: `2026-12-03T10:${String(minute).padStart(2, "0")}:00.000Z`,
      });
    yield* message("bot-1", botA, 1);
    yield* message("live-2", liveWorker, 2);
    yield* message("archived-3", archivedWorker, 3);
    yield* message("live-4", liveWorker, 4);
    yield* message("archived-5", archivedWorker, 5);
    // Not Riley's words: the role filter drops it from the scan as it would from FTS.
    yield* seedMessage(sql, {
      messageId: "archived-agent-prompt",
      threadId: archivedWorker,
      role: "user",
      createdBy: "agent",
      creationSource: "server",
      text: "Kestrel rollout prompt from the Bot.",
      createdAt: "2026-12-03T10:06:00.000Z",
    });
    yield* runMigrations();

    const indexed = yield* indexedMessageIds(sql);
    assert.isTrue(indexed.has("live-4"));
    assert.isFalse(indexed.has("archived-5"));

    const search = (limit: number) =>
      searchBotHistory(sql, {
        botThreadId: botA,
        query: "Kestrel rollout",
        scope: "own_threads",
        limit,
      });
    const all = yield* search(10);
    // The Bot's own message ranks first; automated worker hits follow newest first.
    assert.deepStrictEqual(
      all.hits.map((hit) => hit.messageId),
      ["bot-1", "archived-5", "live-4", "archived-3", "live-2"],
    );
    assert.isFalse(all.truncated);
    const top = yield* search(3);
    assert.deepStrictEqual(
      top.hits.map((hit) => hit.messageId),
      ["bot-1", "archived-5", "live-4"],
    );
    assert.isTrue(top.truncated);
  }).pipe(Effect.provide(freshDatabase)),
);

it.effect(
  "finds FTS5 matches, demotes wakes below interactive chat, masks secrets, normalizes diacritics/phrases, and respects Bot isolation",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedThread(sql, { threadId: botA, isBot: true });
      yield* seedThread(sql, { threadId: botB, isBot: true });
      yield* seedThread(sql, { threadId: workerA, parentThreadId: botA, isBot: false });

      yield* seedMessage(sql, {
        messageId: "m-alex-1",
        threadId: botA,
        runId: "run-interactive",
        role: "user",
        text: "We switched the billing webhook to Stripe key sk_live_abcdefghijklmnopqrstuvwxyz123456 and cutover date is Friday.",
        createdAt: "2026-12-01T10:00:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-bot-1",
        threadId: botA,
        runId: "run-interactive",
        role: "assistant",
        text: "Got it, Stripe billing cutover is set for Friday.",
        createdAt: "2026-12-01T10:01:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-wake-1",
        threadId: botA,
        runId: "run-wake",
        role: "user",
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "system" }, summary: "Routine" },
        text: "Routine result about Stripe billing cutover check.",
        createdAt: "2026-12-03T10:00:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-wake-reply",
        threadId: botA,
        runId: "run-wake",
        role: "assistant",
        text: "Routine checked Stripe billing cutover status: all quiet.",
        createdAt: "2026-12-03T10:01:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-other-bot",
        threadId: botB,
        role: "user",
        text: "Private Bot B Stripe billing secret plan.",
        createdAt: "2026-12-04T10:00:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-worker-a",
        threadId: workerA,
        role: "assistant",
        text: "Worker verified Stripe billing tests passed.",
        createdAt: "2026-12-04T11:00:00.000Z",
      });

      const mainOnly = yield* searchBotHistory(sql, { botThreadId: botA, query: "Stripe billing" });
      assert.strictEqual(mainOnly.hits.length, 3);
      assert.isFalse(mainOnly.hits[0]!.automated);
      assert.isFalse(mainOnly.hits[1]!.automated);
      assert.isTrue(mainOnly.hits[2]!.automated);
      assert.strictEqual(mainOnly.hits[2]!.messageId, "m-wake-reply");
      assert.notInclude(
        mainOnly.hits.find((h) => h.messageId === "m-alex-1")!.snippet,
        "sk_live_abcdefghijklmnopqrstuvwxyz123456",
      );
      assert.isUndefined(mainOnly.hits.find((h) => h.threadId === botB));

      // Searching for masked secret text must not return the message ID (no secret oracle).
      assert.lengthOf(
        (yield* searchBotHistory(sql, {
          botThreadId: botA,
          query: "sk_live_abcdefghijklmnopqrstuvwxyz123456",
        })).hits,
        0,
      );

      // Diacritic folding, quoted phrase order, and mixed NFC/NFD matching.
      yield* seedMessage(sql, {
        messageId: "m-elan",
        threadId: botA,
        role: "user",
        text: `Review the Élan launch checklist before alpha beta rollout; status: 배포 ${"완료".normalize("NFD")}.`,
        createdAt: "2026-12-04T12:00:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-reversed",
        threadId: botA,
        role: "user",
        text: "We checked beta before alpha.",
        createdAt: "2026-12-04T12:01:00.000Z",
      });
      assert.strictEqual(
        (yield* searchBotHistory(sql, { botThreadId: botA, query: "elan" })).hits[0]?.messageId,
        "m-elan",
      );
      assert.deepStrictEqual(
        (yield* searchBotHistory(sql, { botThreadId: botA, query: '"alpha beta"' })).hits.map(
          (h) => h.messageId,
        ),
        ["m-elan"],
      );
      assert.deepStrictEqual(
        (yield* searchBotHistory(sql, { botThreadId: botA, query: '"배포 완료"' })).hits.map(
          (h) => h.messageId,
        ),
        ["m-elan"],
      );

      // own_threads includes Bot A's worker (automated) and still excludes Bot B.
      const withWorkers = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "Stripe billing",
        scope: "own_threads",
      });
      assert.isDefined(withWorkers.hits.find((h) => h.messageId === "m-worker-a" && h.automated));
      assert.isUndefined(withWorkers.hits.find((h) => h.threadId === botB));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("enforces the 2,000-character total snippet budget across many hits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread(sql, { threadId: botA, isBot: true });
    for (let i = 0; i < 15; i++) {
      yield* seedMessage(sql, {
        messageId: `m-bulk-${i}`,
        threadId: botA,
        role: "user",
        text: `Decision ${i} about deployment pipeline ${"detail ".repeat(80)}`,
        createdAt: `2026-12-01T10:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }
    const result = yield* searchBotHistory(sql, {
      botThreadId: botA,
      query: "deployment pipeline",
      limit: 20,
    });
    assert.isAtMost(
      result.hits.reduce((sum, hit) => sum + hit.snippet.length, 0),
      HISTORY_SEARCH_MAX_CHARS,
    );
    assert.isTrue(result.truncated);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["provenanceguard", "pq"])(
  "only names owner-authored history as Riley's (%s)",
  (query) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotChatTables(sql);
      yield* seedThread(sql, { threadId: botA, isBot: true });
      const fixture = (messageId: string, input: Partial<Parameters<typeof seedMessage>[1]> = {}) =>
        seedMessage(sql, {
          messageId,
          threadId: botA,
          role: "user",
          text: "Synthetic provenanceguard pq fixture.",
          createdAt: "2026-12-04T12:00:00.000Z",
          ...input,
        });

      yield* fixture("owner", { createdAt: "2026-12-04T12:00:30.000Z" });
      yield* fixture("owner-legacy", { omitCreationSource: true });
      yield* fixture("unknown-actor", { omitCreatedBy: true });
      yield* fixture("bot-creation-prompt", { creationSource: "server" });
      yield* fixture("forwarded-guest", {
        createdAt: "2026-12-04T12:01:00.000Z",
        context: {
          version: 1,
          records: [],
          guest: {
            guestMessageId: GuestMessageId.make("fixture-guest"),
            name: "Synthetic Guest",
            text: "Synthetic provenanceguard pq fixture.",
          },
        },
      });
      yield* fixture("scheduled", { scheduledTaskId: "fixture-scheduled" });
      yield* fixture("local-bot", { creationSource: "mcp", senderThreadId: workerA });
      yield* fixture("linked-bot", {
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("fixture-peer"),
          threadId: workerA,
          title: "Synthetic Bot",
        },
      });
      yield* fixture("agent-wake", { createdBy: "agent", creationSource: "server" });
      yield* fixture("assistant", { role: "assistant" });
      yield* fixture("malformed-source", { createdAt: "2026-12-04T12:02:00.000Z" });
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.creationSource', json('"scheduled_task"'))
        WHERE message_id = 'malformed-source'
      `;

      const hits = (role: "all" | "owner" | "assistant", limit = 20) =>
        searchBotHistory(sql, { botThreadId: botA, query, role, limit }).pipe(
          Effect.map(({ hits }) => hits.map((hit) => `${hit.role}:${hit.messageId}`).sort()),
        );
      assert.deepStrictEqual(yield* hits("all"), [
        "assistant:assistant",
        "owner:owner",
        "owner:owner-legacy",
      ]);
      assert.deepStrictEqual(yield* hits("owner", 1), ["owner:owner"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "finds a card answer only once it reached the Bot and recovers legacy typed answers",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotChatTables(sql);
      yield* seedThread(sql, { threadId: botA, isBot: true });
      const card = (questionId: string, delivery: string, attempt: number) => sql`
      INSERT INTO nuko_bot_questions
        (question_id, bot_thread_id, created_at, question, options_json, status, delivery,
         delivery_attempt)
      VALUES (${questionId}, ${botA}, '2026-12-02T09:00:00.000Z', 'Which vendor?', '[]',
        'answered', ${delivery}, ${attempt})
    `;
      const answer = (questionId: string, attempt: number, text: string, createdAt: string) =>
        seedMessage(sql, {
          messageId: nukoQuestionAnswerMessageId(questionId, attempt),
          threadId: botA,
          runId: `run-${questionId}-${attempt}`,
          role: "user",
          text,
          createdAt,
        });
      yield* card("q-failed", "failed", 0);
      yield* answer(
        "q-failed",
        0,
        "Go with the Quokka vendor for refunds.",
        "2026-12-02T10:00:00.000Z",
      );
      yield* card("q-again", "delivered", 1);
      yield* answer("q-again", 0, "Quokka vendor, first attempt.", "2026-12-02T11:00:00.000Z");
      yield* answer("q-again", 1, "Quokka vendor, delivered attempt.", "2026-12-02T12:00:00.000Z");

      const delivered = yield* searchBotHistory(sql, { botThreadId: botA, query: "Quokka vendor" });
      assert.deepStrictEqual(
        delivered.hits.map((hit) => hit.messageId),
        [nukoQuestionAnswerMessageId("q-again", 1)],
      );

      for (const kind of legacyExclusions) yield* seedLegacyAnswer(sql, botA, kind);
      for (const kind of legacyRecoveries) yield* seedLegacyAnswer(sql, botA, kind);
      assert.deepStrictEqual(
        (yield* searchBotHistory(sql, {
          botThreadId: botA,
          role: "owner",
          query: "Cobalt instrument",
        })).hits,
        [],
      );
      for (const query of ["Violet", "Vi"]) {
        const legacy = yield* searchBotHistory(sql, { botThreadId: botA, role: "owner", query });
        assert.deepStrictEqual(
          legacy.hits.map(({ messageId, snippet }) => [messageId, snippet]).sort(),
          legacyRecoveries.map((kind) => [legacyMessageId(kind), legacyTypedText(kind)]).sort(),
          query,
        );
      }
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "withholds a resumed run's reply when the message it resumes was incognito or forgotten",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedThread(sql, { threadId: botA, isBot: true });
      const run = (runId: string, ordinal: number, payload: Record<string, unknown>) => sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${botA}, ${ordinal}, 'claude', 'completed', '2026-12-02T10:00:00.000Z',
        '2026-12-02T10:05:00.000Z', ${JSON.stringify(payload)})
    `;
      yield* run("run-incognito", 1, {});
      yield* run("run-resumed", 2, { restartContinuationOfRunId: "run-incognito" });
      yield* run("run-plain", 3, {});
      yield* run("run-forgotten", 4, {});
      yield* run("run-forgotten-resumed", 5, { manualContinuationOfRunId: "run-forgotten" });
      yield* seedMessage(sql, {
        messageId: "m-forgotten",
        threadId: botA,
        role: "user",
        text: "The Wombat vault opens with the blue key.",
        createdAt: "2026-12-02T10:07:00.000Z",
        runId: "run-forgotten",
      });
      yield* seedMessage(sql, {
        messageId: "m-forgotten-reply",
        threadId: botA,
        role: "assistant",
        text: "Understood about the Wombat vault.",
        createdAt: "2026-12-02T10:08:00.000Z",
        runId: "run-forgotten-resumed",
      });
      yield* seedMessage(sql, {
        messageId: "m-incognito",
        threadId: botA,
        role: "user",
        text: "Off the record: the Wombat budget is tight.",
        createdAt: "2026-12-02T10:00:00.000Z",
        runId: "run-incognito",
      });
      yield* seedMessage(sql, {
        messageId: "m-resume",
        threadId: botA,
        role: "user",
        text: "Continue.",
        createdAt: "2026-12-02T10:02:00.000Z",
        runId: "run-resumed",
        createdBy: "agent",
        creationSource: "server",
      });
      yield* seedMessage(sql, {
        messageId: "m-resumed-reply",
        threadId: botA,
        role: "assistant",
        text: "Noted, the Wombat budget stays between us.",
        createdAt: "2026-12-02T10:04:00.000Z",
        runId: "run-resumed",
      });
      yield* seedMessage(sql, {
        messageId: "m-plain-reply",
        threadId: botA,
        role: "assistant",
        text: "The Wombat launch is on Friday.",
        createdAt: "2026-12-02T10:06:00.000Z",
        runId: "run-plain",
      });
      yield* addMemoryControlRule({
        botThreadId: botA,
        mode: "incognito",
        excludedMessageIds: ["m-incognito"],
      });
      yield* addMemoryControlRule({
        botThreadId: botA,
        mode: "forget",
        claim: "The Wombat vault opens with the blue key.",
      });

      const found = yield* searchBotHistory(sql, { botThreadId: botA, query: "Wombat" });
      assert.deepStrictEqual(
        found.hits.map((hit) => hit.messageId),
        ["m-plain-reply"],
      );
    }).pipe(
      Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);
