import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  GuestMessageId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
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
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (
      ${input.threadId},
      'proj-1',
      'Thread',
      'claudeAgent',
      'full-access',
      'default',
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      ${JSON.stringify({
        id: input.threadId,
        lineage:
          input.parentThreadId === undefined
            ? null
            : { parentThreadId: input.parentThreadId, relationshipToParent: "worker" },
        botConfig: input.isBot ? { avatar: "fox" } : null,
      })}
    )
  `;

it.effect(
  "finds FTS5 matches, demotes automated wake/routine turns below interactive chat, masks secrets, and respects Bot isolation",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedThread(sql, { threadId: botA, isBot: true });
      yield* seedThread(sql, { threadId: botB, isBot: true });
      yield* seedThread(sql, { threadId: workerA, parentThreadId: botA, isBot: false });

      // Older interactive turn from Julio + Bot reply.
      yield* seedMessage(sql, {
        messageId: "m-julio-1",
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

      // Newer automated wake + assistant reply on the same topic — MUST demote below interactive!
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

      // Another Bot's private chat on the same topic — MUST NEVER leak.
      yield* seedMessage(sql, {
        messageId: "m-other-bot",
        threadId: botB,
        role: "user",
        text: "Private Bot B Stripe billing secret plan.",
        createdAt: "2026-12-04T10:00:00.000Z",
      });

      // Bot A's worker thread — included only with scope: "own_threads" and flagged automated.
      yield* seedMessage(sql, {
        messageId: "m-worker-a",
        threadId: workerA,
        role: "assistant",
        text: "Worker verified Stripe billing tests passed.",
        createdAt: "2026-12-04T11:00:00.000Z",
      });

      const mainOnly = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "Stripe billing",
      });
      assert.strictEqual(mainOnly.hits.length, 3);
      // First two hits are interactive (automated: false), third is the newer wake reply (automated: true).
      assert.isFalse(mainOnly.hits[0]!.automated);
      assert.isFalse(mainOnly.hits[1]!.automated);
      assert.isTrue(mainOnly.hits[2]!.automated);
      assert.strictEqual(mainOnly.hits[2]!.messageId, "m-wake-reply");
      // Secret was masked!
      const julioHit = mainOnly.hits.find((h) => h.messageId === "m-julio-1")!;
      assert.notInclude(julioHit.snippet, "sk_live_abcdefghijklmnopqrstuvwxyz123456");
      // Bot B's message never appears.
      assert.isUndefined(mainOnly.hits.find((h) => h.threadId === botB));

      // Searching for text inside a masked secret must NOT return the message ID (no secret oracle).
      const secretOracle = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "sk_live_abcdefghijklmnopqrstuvwxyz123456",
      });
      assert.lengthOf(secretOracle.hits, 0);

      // Diacritics fold consistently (elan matches Élan) and quoted phrases enforce order/contiguity.
      yield* seedMessage(sql, {
        messageId: "m-elan",
        threadId: botA,
        role: "user",
        text: "Review the Élan launch checklist before alpha beta rollout.",
        createdAt: "2026-12-04T12:00:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-reversed",
        threadId: botA,
        role: "user",
        text: "We checked beta before alpha.",
        createdAt: "2026-12-04T12:01:00.000Z",
      });
      const elanHits = yield* searchBotHistory(sql, { botThreadId: botA, query: "elan" });
      assert.strictEqual(elanHits.hits[0]?.messageId, "m-elan");
      yield* seedMessage(sql, {
        messageId: "m-vietnam",
        threadId: botA,
        role: "user",
        text: `Shipping to Việt Nam and ${"Việt Nam".normalize("NFD")} plus Yoruba ẹ̀kọ́.`,
        createdAt: "2026-12-04T12:00:30.000Z",
      });
      const vietHits = yield* searchBotHistory(sql, { botThreadId: botA, query: '"viet nam"' });
      assert.deepStrictEqual(
        vietHits.hits.map((h) => h.messageId),
        ["m-vietnam"],
      );
      const yorubaHits = yield* searchBotHistory(sql, { botThreadId: botA, query: "eko" });
      assert.deepStrictEqual(
        yorubaHits.hits.map((h) => h.messageId),
        ["m-vietnam"],
      );
      const phraseHits = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"alpha beta"',
      });
      assert.deepStrictEqual(
        phraseHits.hits.map((h) => h.messageId),
        ["m-elan"],
      );

      // Exact double-space phrase, composed/decomposed Hangul, voiced Japanese kana, and 2-code-point emoji.
      yield* seedMessage(sql, {
        messageId: "m-special",
        threadId: botA,
        role: "user",
        text: `Exact spacing alpha  beta, Hangul ${"배포 완료".normalize("NFD")}, kana がっこう, and tag 🙂x.`,
        createdAt: "2026-12-04T12:02:00.000Z",
      });
      yield* seedMessage(sql, {
        messageId: "m-unvoiced-kana",
        threadId: botA,
        role: "user",
        text: "Unvoiced kana かっこう only.",
        createdAt: "2026-12-04T12:02:30.000Z",
      });
      const voicedKana = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"がっこう"',
      });
      assert.deepStrictEqual(
        voicedKana.hits.map((h) => h.messageId),
        ["m-special"],
      );

      // Multi-term query combining a Unicode variant group with another term must join via explicit AND,
      // mixed NFC/NFD phrases must match, and snippets after long decomposed Hangul runs must include the match.
      yield* seedMessage(sql, {
        messageId: "m-mixed-unicode",
        threadId: botA,
        role: "user",
        text: `${"가나다라 ".repeat(80).normalize("NFD")}reminder: ${"한글 시험".normalize("NFD")} がっこう final-needle-token`,
        createdAt: "2026-12-04T12:03:00.000Z",
      });
      const combinedAnd = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"がっこう" reminder',
      });
      assert.deepStrictEqual(
        combinedAnd.hits.map((h) => h.messageId),
        ["m-mixed-unicode"],
      );
      const mixedPhrase = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"한글 시험 がっこう"',
      });
      assert.deepStrictEqual(
        mixedPhrase.hits.map((h) => h.messageId),
        ["m-mixed-unicode"],
      );
      const snippetHit = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "final-needle-token",
      });
      assert.strictEqual(snippetHit.hits[0]?.messageId, "m-mixed-unicode");
      assert.include(snippetHit.hits[0]!.snippet, "final-needle-token");

      // Context-sensitive Greek final sigma casing in a long message must center the snippet on ΚΟΣΜΟΣ.
      yield* seedMessage(sql, {
        messageId: "m-greek-sigma",
        threadId: botA,
        role: "user",
        text: `${"padding text ".repeat(50)}ΚΟΣΜΟΣ`,
        createdAt: "2026-12-04T12:03:30.000Z",
      });
      const greekHit = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "κοσμος",
      });
      assert.strictEqual(greekHit.hits[0]?.messageId, "m-greek-sigma");
      assert.include(greekHit.hits[0]!.snippet, "ΚΟΣΜΟΣ");

      // Decomposed kana (`か\u3099っこう`) at the end of a long message must center the snippet on `がっこう`.
      yield* seedMessage(sql, {
        messageId: "m-decomposed-kana-long",
        threadId: botA,
        role: "user",
        text: `${"long prefix ".repeat(50)}${"がっこう".normalize("NFD")}`,
        createdAt: "2026-12-04T12:03:35.000Z",
      });
      const decomposedKanaSnippet = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"がっこう"',
      });
      const kanaLongHit = decomposedKanaSnippet.hits.find(
        (h) => h.messageId === "m-decomposed-kana-long",
      );
      assert.isDefined(kanaLongHit);
      assert.include(kanaLongHit!.snippet, "がっこう");

      // Seed an older mixed-normalization short phrase (`배포` NFC + `완료` NFD) and an older
      // straight-apostrophe phrase, then insert 5,005 newer decoy messages containing all three
      // words (`한글`, `시험`, `がっこう`) out of order to prove pagination recovers deep hits.
      yield* seedMessage(sql, {
        messageId: "m-mixed-short",
        threadId: botA,
        role: "user",
        text: `Status: 배포 ${"완료".normalize("NFD")} and 한글 がっこう' ok.`,
        createdAt: "2026-12-04T12:03:40.000Z",
      });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < 5_005; i += 1) {
            yield* seedMessage(sql, {
              messageId: `m-decoy-deep-${i}`,
              threadId: botA,
              role: "user",
              text: `Decoy ${i}: がっこう then 한글 then 시험 out of order.`,
              createdAt: "2026-12-04T13:00:00.000Z",
            });
          }
        }),
      );
      const uncrowdedMixed = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"한글 시험 がっこう"',
      });
      assert.deepStrictEqual(
        uncrowdedMixed.hits.map((h) => h.messageId),
        ["m-mixed-unicode"],
      );
      const mixedShort = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"배포 완료"',
      });
      assert.deepStrictEqual(
        mixedShort.hits.map((h) => h.messageId),
        ["m-mixed-short", "m-special"],
      );
      const curlyApostrophe = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"한글 がっこう’"',
      });
      assert.deepStrictEqual(
        curlyApostrophe.hits.map((h) => h.messageId),
        ["m-mixed-short"],
      );
      const doubleSpace = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: '"alpha  beta"',
      });
      assert.deepStrictEqual(
        doubleSpace.hits.map((h) => h.messageId),
        ["m-special"],
      );
      const emojiQuery = yield* searchBotHistory(sql, { botThreadId: botA, query: "🙂x" });
      assert.deepStrictEqual(
        emojiQuery.hits.map((h) => h.messageId),
        ["m-special"],
      );

      // Left curly apostrophe (`‘release’`), Georgian case folding (`გაგიგე` / `ᲒᲐᲒᲘᲒᲔ`),
      // Greek question mark NFC equivalence (`"; alpha"` / `; alpha`), and multi-page FTS
      // pagination past >200 newer ASCII decoy messages must all match cleanly.
      yield* seedMessage(sql, {
        messageId: "m-edge-unicode",
        threadId: botA,
        role: "user",
        text: "Tagged ‘release’ with ᲒᲐᲒᲘᲒᲔ and ; alpha plus exact_fts_target.",
        createdAt: "2026-12-04T12:04:00.000Z",
      });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < 240; i += 1) {
            yield* seedMessage(sql, {
              messageId: `m-fts-page-decoy-${i}`,
              threadId: botA,
              role: "user",
              text: `Decoy ${i}: sk_live_secret_exact_fts_target_${String(i).padStart(20, "0")} only.`,
              createdAt: "2026-12-04T13:10:00.000Z",
            });
          }
        }),
      );
      const leftCurly = yield* searchBotHistory(sql, { botThreadId: botA, query: "‘release’" });
      assert.deepStrictEqual(
        leftCurly.hits.map((h) => h.messageId),
        ["m-edge-unicode"],
      );
      const georgian = yield* searchBotHistory(sql, { botThreadId: botA, query: "გაგიგე" });
      assert.deepStrictEqual(
        georgian.hits.map((h) => h.messageId),
        ["m-edge-unicode"],
      );
      const greekSemi = yield* searchBotHistory(sql, { botThreadId: botA, query: '"; alpha"' });
      assert.deepStrictEqual(
        greekSemi.hits.map((h) => h.messageId),
        ["m-edge-unicode"],
      );
      const multiPageFts = yield* searchBotHistory(sql, {
        botThreadId: botA,
        query: "exact_fts_target",
        limit: 5,
      });
      assert.deepStrictEqual(
        multiPageFts.hits.map((h) => h.messageId),
        ["m-edge-unicode"],
      );

      // own_threads includes Bot A's worker (demoted as automated), still excludes Bot B.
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
    const totalChars = result.hits.reduce((sum, hit) => sum + hit.snippet.length, 0);
    assert.isAtMost(totalChars, HISTORY_SEARCH_MAX_CHARS);
    assert.isTrue(result.truncated);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["provenanceguard", "pq"])(
  "only names owner-authored history as Julio's (%s)",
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
      // Missing optional provenance in old rows is not itself a different author, but an
      // unknown actor cannot be called Julio.
      yield* fixture("owner-legacy", { omitCreationSource: true });
      yield* fixture("owner-context", { context: { version: 1, records: [] } });
      yield* fixture("unknown-actor", { omitCreatedBy: true });
      yield* fixture("bot-creation-prompt", { creationSource: "server" });
      yield* fixture("forwarded-guest", {
        // Otherwise as eligible and newer than the owner's message; shouldn't take its only slot.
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

      // These are raw stored rows, not values the normal projection encoder can write.
      const malformed = [
        ["null-schedule", "$.scheduledTaskId", null],
        ["null-sender", "$.senderThreadId", null],
        ["null-linked-sender", "$.linkedSender", null],
        ["null-context", "$.context", null],
        ["scalar-context", "$.context", "legacy"],
        ["missing-context-fields", "$.context", {}],
        ["boolean-context-version", "$.context", { version: true, records: [] }],
        ["scalar-context-records", "$.context", { version: 1, records: false }],
        ["null-guest", "$.context", { version: 1, records: [], guest: null }],
        ["null-source", "$.creationSource", null],
        ["object-source", "$.creationSource", {}],
        ["unknown-source", "$.creationSource", "scheduled_task"],
      ] as const;
      for (const [id, path, value] of malformed) {
        yield* fixture(id, { createdAt: "2026-12-04T12:02:00.000Z" });
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, ${path}, json(${JSON.stringify(value)}))
          WHERE message_id = ${id}
        `;
      }

      const delivered = nukoQuestionAnswerMessageId("provenance-delivered", 0);
      const failed = nukoQuestionAnswerMessageId("provenance-failed", 0);
      yield* sql`
        INSERT INTO nuko_bot_questions
          (question_id, bot_thread_id, created_at, question, options_json, status, delivery, delivery_attempt)
        VALUES
          ('provenance-delivered', ${botA}, '2026-12-04T12:00:00.000Z', 'Synthetic question?', '[]', 'answered', 'delivered', 0),
          ('provenance-failed', ${botA}, '2026-12-04T12:00:00.000Z', 'Synthetic question?', '[]', 'answered', 'failed', 0)
      `;
      yield* fixture(delivered, { creationSource: "mobile" });
      yield* fixture(failed, { creationSource: "mobile" });

      const hits = (role: "all" | "julio" | "assistant", limit = 20) =>
        searchBotHistory(sql, { botThreadId: botA, query, role, limit }).pipe(
          Effect.map(({ hits }) => hits.map((hit) => `${hit.role}:${hit.messageId}`).sort()),
        );
      const owner = [
        "julio:owner",
        "julio:owner-context",
        "julio:owner-legacy",
        `julio:${delivered}`,
      ].sort();
      assert.deepStrictEqual(
        {
          all: yield* hits("all"),
          julio: yield* hits("julio"),
          assistant: yield* hits("assistant"),
          firstOwner: yield* hits("julio", 1),
        },
        {
          all: ["assistant:assistant", ...owner],
          julio: owner,
          assistant: ["assistant:assistant"],
          firstOwner: ["julio:owner"],
        },
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// Codex round 23: a card answer no provider took came back as Julio's words while its card offered
// Send again.
it.effect("finds a card answer only once it reached the Bot", () =>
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
    // Refused by a usage limit, and waiting on Send again.
    yield* card("q-failed", "failed", 0);
    yield* answer(
      "q-failed",
      0,
      "Go with the Quokka vendor for refunds.",
      "2026-12-02T10:00:00.000Z",
    );
    // Refused once, then sent again and delivered: only the second message reached the Bot.
    yield* card("q-again", "delivered", 1);
    yield* answer("q-again", 0, "Quokka vendor, first attempt.", "2026-12-02T11:00:00.000Z");
    yield* answer("q-again", 1, "Quokka vendor, delivered attempt.", "2026-12-02T12:00:00.000Z");

    const result = yield* searchBotHistory(sql, { botThreadId: botA, query: "Quokka vendor" });
    assert.deepStrictEqual(
      result.hits.map((hit) => hit.messageId),
      [nukoQuestionAnswerMessageId("q-again", 1)],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// A legacy "answered" card and its projected message existed even when the queue never ran.
it.effect("legacy card exclusions never credit an unconsumed or Bot-authored answer", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread(sql, { threadId: botA, isBot: true });
    for (const kind of legacyExclusions) {
      yield* seedLegacyAnswer(sql, botA, kind);
    }
    const result = yield* searchBotHistory(sql, {
      botThreadId: botA,
      role: "julio",
      query: "Violet",
    });
    assert.deepStrictEqual(result.hits, []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// ASCII words use FTS; short tokens use the separate scoped keyset scan.
it.effect.each([
  ["Violet", "Cobalt instrument"],
  ["Vi", "Co"],
] as const)(
  "legacy card history finds only the typed words of a consumed first answer (%s)",
  ([query, questionText]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedThread(sql, { threadId: botA, isBot: true });
      for (const kind of legacyRecoveries) yield* seedLegacyAnswer(sql, botA, kind);
      const search = (query: string) =>
        searchBotHistory(sql, { botThreadId: botA, role: "julio", query });
      assert.deepStrictEqual((yield* search(questionText)).hits, []);
      const result = yield* search(query);
      assert.deepStrictEqual(
        result.hits.map(({ messageId, snippet }) => [messageId, snippet]).sort(),
        legacyRecoveries.map((kind) => [legacyMessageId(kind), legacyTypedText(kind)]).sort(),
        query,
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
